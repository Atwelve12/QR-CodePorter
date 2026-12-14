/** WebRTC 连接配置：只做 DataChannel，因此 SDP 很小，适合塞进二维码。 */

export interface TurnConfig {
  urls: string[];
  username?: string;
  credential?: string;
}

export const STUN_SERVERS: RTCIceServer[] = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] },
];

export interface PeerOptions {
  /** 诊断/验证用：只收集中继候选，强制流量走 TURN */
  relayOnly?: boolean;
}

/** 同一 Wi-Fi 走直连即可；跨网络时由 TURN 提供中继候选。 */
export function createPeerConnection(
  turn: TurnConfig[] = [],
  options: PeerOptions = {},
): RTCPeerConnection {
  const iceServers: RTCIceServer[] = [...STUN_SERVERS];
  for (const entry of turn) {
    if (!entry.urls.length) continue;
    iceServers.push({
      urls: entry.urls,
      ...(entry.username ? { username: entry.username } : {}),
      ...(entry.credential ? { credential: entry.credential } : {}),
    });
  }

  return new RTCPeerConnection({
    iceServers,
    bundlePolicy: 'max-bundle',
    rtcpMuxPolicy: 'require',
    iceTransportPolicy: options.relayOnly ? 'relay' : 'all',
  });
}

/**
 * 等 ICE 收集完成，让 SDP 自包含（二维码信令无法再补发 candidate）。
 * 超时后继续，至少 host 候选通常已经在里面了。
 */
export function waitForIceComplete(pc: RTCPeerConnection, timeoutMs = 4000): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve();

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      pc.removeEventListener('icecandidate', onCandidate);
      resolve();
    };

    const onChange = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const onCandidate = (event: RTCPeerConnectionIceEvent) => {
      if (event.candidate === null) finish();
    };

    const timer = window.setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onChange);
    pc.addEventListener('icecandidate', onCandidate);
  });
}

export function localSdp(pc: RTCPeerConnection): string {
  const description = pc.localDescription;
  if (!description?.sdp) throw new Error('本地 SDP 尚未生成');
  return description.sdp;
}

export type ConnectionPath = 'direct' | 'relay' | 'unknown';

/**
 * 判断实际生效的 ICE 候选对：任一端是 relay，说明走了 TURN 中继。
 * 刚连上时统计可能还没准备好，做几次短轮询。
 */
export async function detectConnectionPath(
  pc: RTCPeerConnection,
  attempts = 12,
  intervalMs = 300,
): Promise<ConnectionPath> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const path = await readSelectedPair(pc);
    if (path !== 'unknown') return path;
    await new Promise((resolve) => window.setTimeout(resolve, intervalMs));
  }
  return 'unknown';
}

async function readSelectedPair(pc: RTCPeerConnection): Promise<ConnectionPath> {
  try {
    const stats = await pc.getStats();
    const selected: RTCIceCandidatePairStats[] = [];

    stats.forEach((report) => {
      if (report.type !== 'candidate-pair') return;
      const pair = report as RTCIceCandidatePairStats & { selected?: boolean };
      if (pair.state !== 'succeeded') return;
      if (!pair.nominated && !pair.selected) return;
      selected.push(pair);
    });

    const pair = selected[0];
    if (!pair) return 'unknown';

    const local = pair.localCandidateId
      ? (stats.get(pair.localCandidateId) as { candidateType?: string } | undefined)
      : undefined;
    const remote = pair.remoteCandidateId
      ? (stats.get(pair.remoteCandidateId) as { candidateType?: string } | undefined)
      : undefined;

    const types = [local?.candidateType, remote?.candidateType];
    if (types.includes('relay')) return 'relay';
    if (types.some((type) => type === 'host' || type === 'srflx' || type === 'prflx')) {
      return 'direct';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
