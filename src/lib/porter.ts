/**
 * 传输层：WebRTC DataChannel 上的二进制协议。
 *  - 控制消息 = JSON 字符串
 *  - 数据 = 二进制帧 [0x01][payload...]，16 KiB 一片，带 SHA-256 校验与 ACK
 *  - SAS = 两端 nonce 派生的 4 位校验码，用于防中间人（二维码模式下为额外确认）
 */

import {
  base64UrlEncode,
  concatBytes,
  randomBytes,
  sha256,
  sha256Hex,
  utf8Encode,
} from './bytes';

const CHUNK_SIZE = 16 * 1024;
const BUFFERED_LOW = 64 * 1024;
const RECEIVE_TIMEOUT_MS = 30_000;
const RECEIPT_TIMEOUT_MS = 20_000;

const FRAME_DATA = 0x01;

export type PorterRole = 'pc' | 'phone';

export interface PorterMeta {
  len: number;
  sha256: string;
  label?: string;
}

export interface PorterPayload {
  bytes: Uint8Array;
  meta: PorterMeta;
}

type JsonMessage =
  | { t: 'hi'; n: string }
  | { t: 'meta'; len: number; sha: string; label?: string }
  | { t: 'end'; len: number; sha: string }
  | { t: 'ok'; sha: string }
  | { t: 'err'; message: string };

export class Porter {
  readonly role: PorterRole;
  readonly nonce: string;

  sas: string | null = null;

  onopen?: () => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onprogress?: (received: number, total: number) => void;
  onpayload?: (payload: PorterPayload) => void;
  onreceipt?: (sha: string) => void;
  onsas?: (sas: string) => void;

  private readonly dc: RTCDataChannel;
  private readonly secret: string;
  private remoteNonce: string | null = null;
  private sasNotified = false;
  private incoming: { chunks: Uint8Array[]; received: number; meta: PorterMeta } | null = null;
  private incomingTimer: number | null = null;
  private receiptResolver: (() => void) | null = null;
  private receiptRejecter: ((error: Error) => void) | null = null;
  private receiptTimer: number | null = null;
  private pendingSha: string | null = null;
  private opened = false;

  constructor(dc: RTCDataChannel, role: PorterRole, secret = '') {
    this.dc = dc;
    this.role = role;
    this.secret = secret;
    this.nonce = base64UrlEncode(randomBytes(16));

    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = BUFFERED_LOW;

    dc.onopen = () => this.handleOpen();
    dc.onclose = () => this.onclose?.();
    dc.onerror = () => this.onerror?.(new Error('数据通道出错'));
    dc.onmessage = (event) => this.handleMessage(event.data);

    // Metered 模式下通道可能在我们接管前就已经 open，这里补一次
    if (dc.readyState === 'open') queueMicrotask(() => this.handleOpen());
  }

  private handleOpen(): void {
    if (this.opened) return;
    this.opened = true;
    this.sendJson({ t: 'hi', n: this.nonce });
    this.onopen?.();
  }

  get isOpen(): boolean {
    return this.dc.readyState === 'open';
  }

  waitForOpen(timeoutMs = 20_000): Promise<void> {
    if (this.isOpen) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        reject(new Error('连接超时：两端网络可能无法直连（NAT 穿透失败）'));
      }, timeoutMs);
      this.dc.addEventListener('open', () => {
        window.clearTimeout(timer);
        resolve();
      }, { once: true });
      this.dc.addEventListener('close', () => {
        window.clearTimeout(timer);
        reject(new Error('连接已关闭'));
      }, { once: true });
    });
  }

  /** 发送一段二进制并等待接收端校验 ACK。 */
  async send(bytes: Uint8Array, label?: string): Promise<void> {
    if (!this.isOpen) throw new Error('数据通道尚未建立');

    const sha = await sha256Hex(bytes);
    this.sendJson({ t: 'meta', len: bytes.length, sha, label });

    for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
      const slice = bytes.subarray(offset, Math.min(offset + CHUNK_SIZE, bytes.length));
      const frame = new Uint8Array(slice.length + 1);
      frame[0] = FRAME_DATA;
      frame.set(slice, 1);
      await this.drain();
      this.dc.send(frame);
    }

    this.sendJson({ t: 'end', len: bytes.length, sha });
    await this.waitForReceipt(sha);
  }

  close(): void {
    try {
      this.dc.close();
    } catch {
      /* 忽略重复关闭 */
    }
  }

  private sendJson(message: JsonMessage): void {
    if (this.dc.readyState !== 'open') return;
    this.dc.send(JSON.stringify(message));
  }

  private handleMessage(data: unknown): void {
    if (typeof data === 'string') {
      this.handleJson(data);
      return;
    }
    const buffer = data instanceof ArrayBuffer ? new Uint8Array(data) : null;
    if (!buffer || buffer.length === 0) return;
    if (buffer[0] !== FRAME_DATA) return;
    if (!this.incoming) {
      this.onerror?.(new Error('收到未预期的数据帧'));
      return;
    }
    const chunk = buffer.slice(1);
    this.incoming.chunks.push(chunk);
    this.incoming.received += chunk.length;
    this.onprogress?.(this.incoming.received, this.incoming.meta.len);
    this.armIncomingTimeout();
  }

  private handleJson(raw: string): void {
    let message: JsonMessage;
    try {
      message = JSON.parse(raw) as JsonMessage;
    } catch {
      return;
    }

    switch (message.t) {
      case 'hi':
        this.remoteNonce = message.n;
        void this.deriveSas();
        break;
      case 'meta':
        this.incoming = {
          chunks: [],
          received: 0,
          meta: { len: message.len, sha256: message.sha, label: message.label },
        };
        this.armIncomingTimeout();
        break;
      case 'end':
        void this.finishReceive(message);
        break;
      case 'ok':
        this.resolveReceipt(message.sha);
        break;
      case 'err':
        this.rejectReceipt(new Error(message.message || '接收端校验失败'));
        break;
      default:
        break;
    }
  }

  private async finishReceive(message: { len: number; sha: string }): Promise<void> {
    const incoming = this.incoming;
    this.incoming = null;
    this.clearIncomingTimeout();
    if (!incoming) return;

    const bytes = concatBytes(...incoming.chunks);
    if (bytes.length !== message.len || bytes.length !== incoming.meta.len) {
      this.sendJson({ t: 'err', message: `长度不一致：${bytes.length}/${message.len}` });
      this.onerror?.(new Error('数据长度校验失败'));
      return;
    }

    const digest = await sha256Hex(bytes);
    if (digest !== message.sha) {
      this.sendJson({ t: 'err', message: 'SHA-256 校验失败' });
      this.onerror?.(new Error('SHA-256 校验失败'));
      return;
    }

    this.sendJson({ t: 'ok', sha: digest });
    this.onpayload?.({ bytes, meta: { ...incoming.meta, len: bytes.length, sha256: digest } });
  }

  private async deriveSas(): Promise<void> {
    if (this.sasNotified || !this.remoteNonce) return;
    const pcNonce = this.role === 'pc' ? this.nonce : this.remoteNonce;
    const phoneNonce = this.role === 'pc' ? this.remoteNonce : this.nonce;
    const digest = await sha256(
      utf8Encode(`porter/sas/1|${this.secret}|${pcNonce}|${phoneNonce}`),
    );
    const value = (((digest[0] << 8) | digest[1]) % 10_000).toString().padStart(4, '0');
    this.sas = value;
    this.sasNotified = true;
    this.onsas?.(value);
  }

  private armIncomingTimeout(): void {
    this.clearIncomingTimeout();
    this.incomingTimer = window.setTimeout(() => {
      this.incoming = null;
      this.onerror?.(new Error('接收超时，数据未完整到达'));
    }, RECEIVE_TIMEOUT_MS);
  }

  private clearIncomingTimeout(): void {
    if (this.incomingTimer !== null) {
      window.clearTimeout(this.incomingTimer);
      this.incomingTimer = null;
    }
  }

  private waitForReceipt(sha: string): Promise<void> {
    this.pendingSha = sha;
    return new Promise((resolve, reject) => {
      this.receiptResolver = () => resolve();
      this.receiptRejecter = reject;
      this.receiptTimer = window.setTimeout(() => {
        this.rejectReceipt(new Error('等待接收确认超时'));
      }, RECEIPT_TIMEOUT_MS);
    });
  }

  private resolveReceipt(sha: string): void {
    if (this.pendingSha && sha !== this.pendingSha) return;
    if (this.receiptTimer !== null) {
      window.clearTimeout(this.receiptTimer);
      this.receiptTimer = null;
    }
    this.pendingSha = null;
    this.receiptResolver?.();
    this.receiptResolver = null;
    this.receiptRejecter = null;
    this.onreceipt?.(sha);
  }

  private rejectReceipt(error: Error): void {
    if (this.receiptTimer !== null) {
      window.clearTimeout(this.receiptTimer);
      this.receiptTimer = null;
    }
    this.receiptRejecter?.(error);
    this.receiptResolver = null;
    this.receiptRejecter = null;
  }

  private async drain(): Promise<void> {
    if (this.dc.bufferedAmount <= BUFFERED_LOW) return;
    await new Promise<void>((resolve) => {
      const onLow = () => {
        this.dc.removeEventListener('bufferedamountlow', onLow);
        resolve();
      };
      this.dc.addEventListener('bufferedamountlow', onLow);
    });
  }
}
