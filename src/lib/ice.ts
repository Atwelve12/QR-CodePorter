/**
 * 从后端 TURN 凭据服务拉取 ICE 配置。
 * 前端只拿到 ICE 服务器数组，拿不到 Metered 的 secretKey。
 */

import type { TurnConfig } from './rtc';

interface IceServersPayload {
  iceServers?: Array<{
    urls?: string | string[];
    username?: string;
    credential?: string;
  }>;
}

export async function fetchIceConfig(
  endpoint: string,
  fetcher: typeof fetch = fetch,
): Promise<TurnConfig[]> {
  const response = await fetcher(endpoint, { headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`ICE 配置接口返回 ${response.status}`);

  const data = (await response.json()) as IceServersPayload;
  const servers = Array.isArray(data.iceServers) ? data.iceServers : [];

  const turn: TurnConfig[] = [];
  for (const server of servers) {
    const raw = server.urls ?? [];
    const urls = (Array.isArray(raw) ? raw : [raw]).filter(
      (url): url is string => typeof url === 'string' && /^turns?:\S+$/i.test(url),
    );
    if (urls.length === 0) continue;

    turn.push({
      urls,
      ...(typeof server.username === 'string' && server.username ? { username: server.username } : {}),
      ...(typeof server.credential === 'string' && server.credential
        ? { credential: server.credential }
        : {}),
    });
  }

  if (turn.length === 0) throw new Error('ICE 接口没有返回 TURN 服务器');
  return turn;
}
