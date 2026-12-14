import { describe, expect, it } from 'vitest';
import { buildPhoneUrl, normalizeSignalCode, packSignal, unpackSignal } from '../src/lib/signal';
import { compactSdp, countCandidates, isValidSdp } from '../src/lib/sdp';
import { base64UrlEncode, utf8Encode } from '../src/lib/bytes';

const FINGERPRINT =
  '5C:1A:39:8E:4F:2B:6D:70:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:12:34:56:78:9A:BC:DE:F0';

const TURN = [
  {
    urls: ['turn:turn.example.com:3478', 'turns:turn.example.com:5349'],
    username: 'demo',
    credential: 'demo-pass',
  },
];

const SDP = [
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=extmap-allow-mixed',
  'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:8hhY',
  'a=ice-pwd:asd88fgpdd777uzjYhagZg',
  'a=ice-options:trickle',
  `a=fingerprint:sha-256 ${FINGERPRINT}`,
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:262144',
  'a=candidate:1 1 udp 2113937151 4c1f2c3a-1b2c-4d5e-8f90-1234567890ab.local 54321 typ host generation 0 ufrag 8hhY network-cost 999',
  'a=candidate:2 1 udp 2113937151 4c1f2c3a-1b2c-4d5e-8f90-1234567890ab.local 54322 typ host generation 0 ufrag 8hhY network-cost 999',
  'a=candidate:3 1 udp 1677729535 203.0.113.7 54323 typ srflx raddr 0.0.0.0 rport 0 generation 0 ufrag 8hhY network-cost 999',
  'a=candidate:4 1 tcp 1518280447 4c1f2c3a-1b2c-4d5e-8f90-1234567890ab.local 9 typ host tcptype active generation 0 ufrag 8hhY network-cost 999',
  'a=candidate:5 1 udp 41885439 198.51.100.9 60000 typ relay raddr 203.0.113.7 rport 54323 generation 0 ufrag 8hhY network-cost 999',
].join('\r\n');

describe('SDP 精简', () => {
  it('保留连接必需属性，丢弃无关属性', () => {
    const compact = compactSdp(SDP);
    expect(compact).toContain('a=ice-ufrag:8hhY');
    expect(compact).toContain('a=ice-pwd:asd88fgpdd777uzjYhagZg');
    expect(compact).toContain(`a=fingerprint:sha-256 ${FINGERPRINT}`);
    expect(compact).toContain('a=setup:actpass');
    expect(compact).toContain('m=application');
    expect(compact).not.toContain('extmap-allow-mixed');
    expect(compact).not.toContain('a=msid-semantic');
    expect(compact).not.toContain('tcptype');
    // 中继候选是 TURN 生效的关键，必须保留
    expect(compact).toContain('typ relay');
    expect(isValidSdp(compact)).toBe(true);
  });

  it('保留中继候选与 UDP 候选，丢弃 TCP 非中继候选', () => {
    const compact = compactSdp(SDP);
    expect(countCandidates(compact)).toBe(4);
    expect(compact).not.toMatch(/\stcp\s/);
  });

  it('精简后体积明显变小', () => {
    expect(compactSdp(SDP).length).toBeLessThan(SDP.length);
  });
});

describe('二维码信令打包', () => {
  it('打包 → 解包后可还原 SDP', async () => {
    const { code, stats } = await packSignal('offer', SDP);
    expect(code).toMatch(/^v1\.[zp]\./);
    expect(stats.candidates).toBe(4);
    expect(stats.packedBytes).toBeLessThan(stats.jsonBytes);

    const envelope = await unpackSignal(code);
    expect(envelope.kind).toBe('offer');
    expect(envelope.v).toBe(1);
    expect(envelope.sdp).toBe(compactSdp(SDP));
  });

  it('配对码足够短，能放进单张二维码', async () => {
    const { code } = await packSignal('answer', SDP);
    // 常见 Chrome DataChannel SDP 压缩后应远小于二维码上限，也便于手机相机识读
    expect(code.length).toBeLessThan(900);
  });

  it('非法配对码给出可读错误', async () => {
    await expect(unpackSignal('hello')).rejects.toThrow(/无法识别|格式不正确/);
    await expect(unpackSignal('v1.z.!!!!')).rejects.toThrow(/无法识别|格式不正确/);
  });

  it('SDP 不完整时拒绝打包', async () => {
    await expect(packSignal('offer', 'v=0\r\n')).rejects.toThrow(/不完整/);
  });

  it('解压后内容损坏时提示重新复制', async () => {
    const { code } = await packSignal('offer', SDP);
    const broken = `${code.slice(0, -6)}AAAAA`;
    await expect(unpackSignal(broken)).rejects.toThrow();
  });
});

describe('TURN 中继随配对码传递', () => {
  it('offer 携带 TURN，解包后原样保留', async () => {
    const { code } = await packSignal('offer', SDP, { turn: TURN });
    const envelope = await unpackSignal(code);
    expect(envelope.turn).toEqual(TURN);
  });

  it('answer 不携带 TURN（电脑端已有配置）', async () => {
    const { code } = await packSignal('answer', SDP, { turn: TURN });
    const envelope = await unpackSignal(code);
    expect(envelope.turn).toBeUndefined();
  });

  it('带 TURN 的配对码仍能放进单张二维码', async () => {
    const { code } = await packSignal('offer', SDP, { turn: TURN });
    expect(code.length).toBeLessThan(1000);
  });

  it('拒绝非 turn:/turns: 的地址', async () => {
    const payload = {
      v: 1,
      kind: 'offer',
      sdp: compactSdp(SDP),
      turn: [{ urls: ['http://evil.example'] }],
    };
    const code = `v1.p.${base64UrlEncode(utf8Encode(JSON.stringify(payload)))}`;
    await expect(unpackSignal(code)).rejects.toThrow(/TURN/);
  });

  it('TURN 地址过长时拒绝', async () => {
    const payload = {
      v: 1,
      kind: 'offer',
      sdp: compactSdp(SDP),
      turn: [{ urls: [`turn:${'a'.repeat(300)}`] }],
    };
    const code = `v1.p.${base64UrlEncode(utf8Encode(JSON.stringify(payload)))}`;
    await expect(unpackSignal(code)).rejects.toThrow(/TURN/);
  });
});

describe('配对码粘贴与链接', () => {
  it('接受纯配对码、#o= 形式、完整 URL 与空白', async () => {
    const { code } = await packSignal('offer', SDP);
    expect(normalizeSignalCode(code)).toBe(code);
    expect(normalizeSignalCode(`  ${code}\n`)).toBe(code);
    expect(normalizeSignalCode(`#o=${code}`)).toBe(code);
    expect(normalizeSignalCode(`https://user.github.io/QR-CodePorter/phone.html#o=${code}`)).toBe(
      code,
    );
  });

  it('生成手机端链接', async () => {
    const { code } = await packSignal('offer', SDP);
    const url = buildPhoneUrl(code, 'https://user.github.io/QR-CodePorter/pc.html');
    expect(url.startsWith('https://user.github.io/QR-CodePorter/phone.html#o=')).toBe(true);
    expect(url).toContain(code);
  });
});
