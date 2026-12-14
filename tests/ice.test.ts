import { describe, expect, it, vi } from 'vitest';
import { fetchIceConfig } from '../src/lib/ice';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('从 ICE 接口获取 TURN 配置', () => {
  it('提取 TURN 条目，忽略 STUN', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        iceServers: [
          { urls: 'stun:stun.relay.metered.ca:80' },
          {
            urls: [
              'turn:global.relay.metered.ca:80',
              'turns:global.relay.metered.ca:443?transport=tcp',
            ],
            username: 'user',
            credential: 'pass',
          },
        ],
      }),
    );

    const config = await fetchIceConfig('/api/ice-servers', fetcher as unknown as typeof fetch);
    expect(config).toEqual([
      {
        urls: ['turn:global.relay.metered.ca:80', 'turns:global.relay.metered.ca:443?transport=tcp'],
        username: 'user',
        credential: 'pass',
      },
    ]);
  });

  it('支持 urls 为字符串的写法', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({
        iceServers: [{ urls: 'turn:relay.example.com:3478', username: 'u', credential: 'p' }],
      }),
    );

    const config = await fetchIceConfig('/x', fetcher as unknown as typeof fetch);
    expect(config[0].urls).toEqual(['turn:relay.example.com:3478']);
  });

  it('接口报错时抛出可读错误', async () => {
    const fetcher = vi.fn(async () => jsonResponse({ error: 'nope' }, 500));
    await expect(fetchIceConfig('/x', fetcher as unknown as typeof fetch)).rejects.toThrow(/500/);
  });

  it('没有 TURN 条目时抛出错误', async () => {
    const fetcher = vi.fn(async () =>
      jsonResponse({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }),
    );
    await expect(fetchIceConfig('/x', fetcher as unknown as typeof fetch)).rejects.toThrow(/TURN/);
  });
});
