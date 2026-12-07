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

/** UDP 候选保留；TCP 候选在手机/局域网场景收益极低，直接丢弃以节省体积。 */
function keepCandidate(line: string): boolean {
  if (/\stcp\s/i.test(line)) return false;
  if (/\styp relay\s/i.test(line)) return false;
  return /\styp (host|srflx|prflx)\s/i.test(line);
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
