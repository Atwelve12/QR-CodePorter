/**
 * 二维码信令：把 SDP 压缩成一段文本配对码，塞进二维码在两端之间传递。
 *  - 零后端：不需要任何信令服务器
 *  - 格式：`v1.z.<base64url(deflate-raw(json))>`，不支持压缩时退回 `v1.p.<base64url>(json)`
 */

import { base64UrlDecode, base64UrlEncode, utf8Encode } from './bytes';
import { compactSdp, countCandidates, isValidSdp } from './sdp';
import type { TurnConfig } from './rtc';

export type SignalKind = 'offer' | 'answer';

export interface SignalEnvelope {
  v: 1;
  kind: SignalKind;
  /** 完整 SDP，`unpackSignal` 会做结构校验 */
  sdp: string;
  /** 电脑端配置的 TURN 中继，随 offer 一起传给手机（手机自动继承） */
  turn?: TurnConfig[];
}

export interface PackStats {
  jsonBytes: number;
  packedBytes: number;
  compressed: boolean;
  candidates: number;
}

const CODE_PATTERN = /^v1\.([zp])\.([A-Za-z0-9_-]+)$/;

/**
 * 用 Blob.stream().pipeThrough() 做压缩/解压。
 * 不要写成 `writer.write()` 再读 readable——Chromium 会因背压把 write 挂住。
 */
async function transform(
  bytes: Uint8Array,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const source = new Blob([bytes as unknown as BlobPart]).stream();
  const buffer = await new Response(source.pipeThrough(stream)).arrayBuffer();
  return new Uint8Array(buffer);
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream === 'undefined') return null;
  try {
    return await transform(bytes, new CompressionStream('deflate-raw'));
  } catch {
    return null;
  }
}

async function inflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('当前浏览器不支持解压缩，请升级浏览器或改用粘贴方式');
  }
  return transform(bytes, new DecompressionStream('deflate-raw'));
}

export interface PackOptions {
  /** 仅 offer 会携带：手机端解析后使用同一组 TURN */
  turn?: TurnConfig[];
}

const TURN_URL_PATTERN = /^turns?:\S+$/i;

/** 校验来自配对码的 TURN 配置，避免把任意地址拉进 ICE。 */
export function sanitizeTurn(value: unknown): TurnConfig[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length === 0) throw new Error('配对码中的 TURN 配置无效');

  const result: TurnConfig[] = [];
  for (const item of value.slice(0, 2)) {
    if (!item || typeof item !== 'object') throw new Error('配对码中的 TURN 配置无效');
    const record = item as { urls?: unknown; username?: unknown; credential?: unknown };
    const rawUrls = Array.isArray(record.urls) ? record.urls : [record.urls];
    const urls = rawUrls
      .slice(0, 6)
      .filter((url): url is string => typeof url === 'string')
      .map((url) => url.trim())
      .filter((url) => TURN_URL_PATTERN.test(url) && url.length <= 200);

    if (urls.length === 0) throw new Error('配对码中的 TURN 地址无效');
    if (typeof record.username === 'string' && record.username.length > 100) {
      throw new Error('配对码中的 TURN 用户名过长');
    }
    if (typeof record.credential === 'string' && record.credential.length > 100) {
      throw new Error('配对码中的 TURN 密码过长');
    }

    result.push({
      urls,
      ...(typeof record.username === 'string' && record.username ? { username: record.username } : {}),
      ...(typeof record.credential === 'string' && record.credential
        ? { credential: record.credential }
        : {}),
    });
  }

  return result.length > 0 ? result : undefined;
}

export async function packSignal(
  kind: SignalKind,
  sdp: string,
  options: PackOptions = {},
): Promise<{ code: string; stats: PackStats }> {
  const compact = compactSdp(sdp);
  if (!isValidSdp(compact)) throw new Error('生成的 SDP 不完整，无法配对');

  const turn = kind === 'offer' ? sanitizeTurn(options.turn) : undefined;
  const payload: SignalEnvelope = { v: 1, kind, sdp: compact, ...(turn ? { turn } : {}) };
  const json = utf8Encode(JSON.stringify(payload));
  const compressed = await deflateRaw(json);
  const body = compressed ?? json;
  const code = `v1.${compressed ? 'z' : 'p'}.${base64UrlEncode(body)}`;

  return {
    code,
    stats: {
      jsonBytes: json.length,
      packedBytes: body.length,
      compressed: compressed !== null,
      candidates: countCandidates(compact),
    },
  };
}

export async function unpackSignal(rawCode: string): Promise<SignalEnvelope> {
  const code = normalizeSignalCode(rawCode);
  const match = CODE_PATTERN.exec(code);
  if (!match) throw new Error('配对码格式不正确（应以 v1.z. 或 v1.p. 开头）');

  const [, mode, body] = match;
  const bytes = base64UrlDecode(body);
  const json = mode === 'z' ? await inflateRaw(bytes) : bytes;

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json));
  } catch {
    throw new Error('配对码解析失败，可能复制不完整');
  }

  const envelope = parsed as Partial<SignalEnvelope>;
  if (envelope.v !== 1 || (envelope.kind !== 'offer' && envelope.kind !== 'answer') || typeof envelope.sdp !== 'string') {
    throw new Error('配对码内容无效');
  }
  if (!isValidSdp(envelope.sdp)) throw new Error('配对码中的 SDP 不完整');
  const turn = sanitizeTurn(envelope.turn);

  return { ...(envelope as SignalEnvelope), ...(turn ? { turn } : {}) };
}

/** 允许粘贴：完整 URL、带 #o= 的链接、带空白的配对码。 */
export function normalizeSignalCode(raw: string): string {
  let value = raw.trim();
  if (!value) throw new Error('配对码为空');

  if (value.includes('#') || /^https?:\/\//i.test(value)) {
    try {
      const base = typeof location !== 'undefined' ? location.href : 'http://localhost/';
      const url = new URL(value, base);
      const fromQuery = url.searchParams.get('o') ?? url.searchParams.get('code');
      if (fromQuery) {
        value = fromQuery;
      } else {
        const hash = url.hash.replace(/^#\/?/, '');
        if (hash.startsWith('o=')) value = decodeURIComponent(hash.slice(2));
      }
    } catch {
      /* 不是合法 URL，按纯文本继续 */
    }
  }

  value = value.replace(/^#?o=/, '').replace(/\s+/g, '');
  if (!CODE_PATTERN.test(value)) throw new Error('无法识别的配对码，请确认复制完整');
  return value;
}

/** 电脑端把「打开手机端」的地址编码进二维码，手机系统相机扫到即可直接打开。 */
export function buildPhoneUrl(code: string, base: string = document.baseURI): string {
  const url = new URL('phone.html', base);
  url.hash = `o=${code}`;
  return url.href;
}

export function readOfferCode(loc: Location = location): string | null {
  const hash = loc.hash.replace(/^#\/?/, '');
  if (hash.startsWith('o=')) return decodeURIComponent(hash.slice(2));
  const fromQuery = new URLSearchParams(loc.search).get('o');
  return fromQuery ?? null;
}
