/**
 * Metered Realtime Messaging 信令适配层。
 *
 * 作用：把「一问一答的应答码」换成「房间码 + 一次扫码」。
 *  - 电脑创建房间，二维码只含 phone.html#m=<房间码>
 *  - 手机扫码后两端 join 同一频道，SDK 负责 SDP/ICE 交换与 TURN 注入
 *  - 数据仍走我们自己的 DataChannel 二进制协议（Porter）
 */

import { MeteredPeer } from '@metered-ca/realtime';

/**
 * publishable key 本来就是公开的（可被任何网页使用），
 * 只是它的频道权限要收紧到 qrporter-*。可用 ?rk= 临时覆盖。
 */
export const DEFAULT_METERED_KEY = 'pk_live_36ab60413514aa9393895e1a48584212f40d4f25';
export const METERED_ROOM_PREFIX = 'qrporter-';

export function resolveMeteredKey(search: string = location.search): string {
  const override = new URLSearchParams(search).get('rk');
  return override && override.startsWith('pk_') ? override : DEFAULT_METERED_KEY;
}

/** 生成不易猜的房间码（去掉易混淆字符）。 */
export function createRoomCode(): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  let code = '';
  for (const byte of bytes) code += alphabet[byte % alphabet.length];
  return `${METERED_ROOM_PREFIX}${code}`;
}

export function readMeteredRoom(loc: Location = location): string | null {
  const hash = loc.hash.replace(/^#\/?/, '');
  if (hash.startsWith('m=')) return decodeURIComponent(hash.slice(2));
  return new URLSearchParams(loc.search).get('m');
}

export function buildMeteredPhoneUrl(room: string, base: string = document.baseURI): string {
  const url = new URL('phone.html', base);
  url.hash = `m=${room}`;
  return url.href;
}

export interface MeteredHandlers {
  onState?: (state: string) => void;
  onChannel: (channel: RTCDataChannel, pc: RTCPeerConnection) => void;
  onPeerLeft?: () => void;
  onError?: (error: Error) => void;
}

export interface MeteredSession {
  room: string;
  close: () => Promise<void>;
}

export async function joinMeteredRoom(
  room: string,
  handlers: MeteredHandlers,
): Promise<MeteredSession> {
  const peer = new MeteredPeer({ apiKey: resolveMeteredKey() });

  peer.on('state-change', ({ to }) => handlers.onState?.(to));

  peer.on('peer-joined', ({ peer: remote }) => {
    const wire = (channel: RTCDataChannel) => {
      handlers.onChannel(channel, remote.pc as unknown as RTCPeerConnection);
    };

    // 接收方：对方创建的通道从这里到达
    remote.on('data-channel', ({ channel }) => wire(channel as RTCDataChannel));

    // 非 polite 的一方负责创建通道（数据类应用靠它驱动 P2P 连接）
    if (!remote.polite) {
      wire(remote.pc.createDataChannel('porter', { ordered: true }) as RTCDataChannel);
    }

    // 信令重连后底层连接会被替换，数据通道需要由创建方重建
    remote.on('connection-reset', () => {
      if (!remote.polite) {
        wire(remote.pc.createDataChannel('porter', { ordered: true }) as RTCDataChannel);
      }
    });
  });

  peer.on('peer-left', () => handlers.onPeerLeft?.());
  peer.on('error', ({ err }) => handlers.onError?.(err));

  await peer.join(room);

  return {
    room,
    close: () => peer.close(),
  };
}
