/**
 * SDP 精简：DataChannel-only 的 SDP 里有大量与信令无关的属性，
 * 它们会显著撑大二维码。这里只保留重建连接所需的最小集合。
 */

const KEEP_PREFIXES = [
  'v=',
  'o=',
  's=',
  't=',
  'a=group:',
  'a=ice-ufrag:',
  'a=ice-pwd:',
  'a=fingerprint:',
  'a=setup:',
  'a=mid:',
  'a=sctp-port:',
  'a=max-message-size:',
  'a=ice-options:',
  'a=end-of-candidates',
  'a=bundle-only',
  'c=IN IP4',
  'm=application',
  'b=AS:',
  'a=candidate:',
];

/**
 * 候选过滤策略：
 * - relay（TURN 中继）**必须保留**，否则二维码信令下对端拿不到中继地址，TURN 形同虚设；
 * - 非 relay 的 TCP 候选收益极低，丢弃以节省二维码体积；
 * - host / srflx / prflx 全部保留。
 */
function keepCandidate(line: string): boolean {
  const match = /\styp (host|srflx|prflx|relay)\b/i.exec(line);
  if (!match) return false;
  const type = match[1].toLowerCase();
  if (type === 'relay') return true;
  if (/\stcp\b/i.test(line)) return false;
  return true;
}

export function compactSdp(sdp: string): string {
  const kept: string[] = [];
  for (const rawLine of sdp.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    if (!KEEP_PREFIXES.some((prefix) => line.startsWith(prefix))) continue;
    if (line.startsWith('a=candidate:') && !keepCandidate(line)) continue;
    kept.push(line);
  }
  return kept.join('\r\n') + '\r\n';
}

export function isValidSdp(sdp: string): boolean {
  return (
    sdp.includes('v=0') &&
    sdp.includes('m=application') &&
    sdp.includes('a=fingerprint:') &&
    sdp.includes('a=ice-ufrag:') &&
    sdp.includes('a=ice-pwd:')
  );
}

export function countCandidates(sdp: string): number {
  return sdp.split(/\r?\n/).filter((line) => line.startsWith('a=candidate:')).length;
}
