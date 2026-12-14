/**
 * TURN 中继配置：跨网络（尤其蜂窝网络 / 对称 NAT）时，STUN 打洞经常失败，
 * 需要 TURN 服务器转发加密后的 DTLS 包。这里只负责校验与本地保存，
 * 配置会随「配对码」一起传给手机端，因此手机上不需要再填一次。
 */

import type { TurnConfig } from './rtc';

export const TURN_STORAGE_KEY = 'qr-codeporter:turn:v1';

const TURN_URL_PATTERN = /^turns?:\S+$/i;
const MAX_URLS = 6;
const MAX_URL_LENGTH = 200;
const MAX_CREDENTIAL_LENGTH = 100;

export interface TurnInput {
  urls: string;
  username?: string;
  credential?: string;
}

/** 把用户输入（可能是逗号/空格分隔的多个地址）解析成 TURN 配置。 */
export function parseTurnInput(input: TurnInput): TurnConfig | null {
  const urls = input.urls
    .split(/[\s,]+/)
    .map((value) => value.trim())
    .filter(Boolean);

  if (urls.length === 0) return null;
  if (urls.length > MAX_URLS) throw new Error(`最多填写 ${MAX_URLS} 个 TURN 地址`);
  for (const url of urls) {
    if (!TURN_URL_PATTERN.test(url)) {
      throw new Error(`TURN 地址必须以 turn: 或 turns: 开头：${url}`);
    }
    if (url.length > MAX_URL_LENGTH) throw new Error('TURN 地址过长');
  }

  const username = input.username?.trim() || undefined;
  const credential = input.credential?.trim() || undefined;
  if ((username?.length ?? 0) > MAX_CREDENTIAL_LENGTH || (credential?.length ?? 0) > MAX_CREDENTIAL_LENGTH) {
    throw new Error('TURN 用户名或密码过长');
  }

  return { urls, username, credential };
}

export function loadTurn(): TurnConfig | null {
  try {
    const raw = localStorage.getItem(TURN_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TurnConfig>;
    return parseTurnInput({
      urls: Array.isArray(parsed.urls) ? parsed.urls.join(' ') : '',
      username: parsed.username,
      credential: parsed.credential,
    });
  } catch {
    return null;
  }
}

export function saveTurn(config: TurnConfig | null): void {
  try {
    if (!config) localStorage.removeItem(TURN_STORAGE_KEY);
    else localStorage.setItem(TURN_STORAGE_KEY, JSON.stringify(config));
  } catch {
    /* 隐私模式下 localStorage 可能不可写，忽略即可 */
  }
}

export function describeTurn(config: TurnConfig | null): string {
  if (!config) return '未启用 · 仅 STUN 直连（适合同一 Wi-Fi）';
  const host = config.urls[0].replace(/^turns?:\/\//i, '').replace(/^turns?:/i, '');
  return `已启用中继 · ${host}${config.urls.length > 1 ? ` 等 ${config.urls.length} 个地址` : ''}`;
}

/**
 * 允许用 URL 参数临时指定 TURN（分享链接 / 排障用），例如：
 *   ?turn=turn:relay.example.com:3478&turnuser=demo&turnpass=secret
 * 不会被写入 localStorage。
 */
export function turnFromUrl(search: string = location.search): TurnConfig | null {
  const params = new URLSearchParams(search);
  const urls = params.get('turn') ?? params.get('turnurls');
  if (!urls) return null;
  try {
    return parseTurnInput({
      urls,
      username: params.get('turnuser') ?? undefined,
      credential: params.get('turnpass') ?? undefined,
    });
  } catch {
    return null;
  }
}
