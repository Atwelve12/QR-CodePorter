/**
 * TURN 凭据服务：给浏览器下发 ICE 配置，密钥始终留在服务端。
 *
 *   GET /api/ice-servers   → { iceServers, ttlSeconds, expiresAt, label }
 *   GET /api/usage         → 每个凭据的本地请求数 + Metered 真实用量（可加 USAGE_TOKEN 保护）
 *   GET /healthz           → 健康检查
 *
 * 启动：METERED_APP_NAME=xxx METERED_SECRET_KEY=xxx node server/index.mjs
 */

import { createServer } from 'node:http';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadEnvFile, loadConfig, validateConfig } from './config.mjs';
import { MeteredClient } from './metered.mjs';
import { CredentialManager } from './credentials.mjs';
import { UsageTracker } from './usage.mjs';

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.length > 0) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress ?? 'unknown';
}

function applyCors(req, res, allowedOrigins) {
  const origin = req.headers.origin;
  if (!origin) return;
  if (allowedOrigins.includes('*')) {
    res.setHeader('access-control-allow-origin', '*');
  } else if (allowedOrigins.includes(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
  }
}

function sendJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(payload);
}

export async function createApp({ config, now = Date.now, logger = console }) {
  const client = new MeteredClient({
    baseUrl: config.baseUrl,
    secretKey: config.secretKey,
    timeoutMs: config.timeoutMs,
  });

  const credentials = new CredentialManager({
    client,
    ttlSeconds: config.ttlSeconds,
    rotateBeforeSeconds: config.rotateBeforeSeconds,
    label: config.label,
    storeFile: join(config.dataDir, 'credentials.json'),
    now,
    logger,
  });

  const usage = new UsageTracker({ storeFile: join(config.dataDir, 'usage.json'), now });

  await credentials.init();
  await usage.init();

  const buckets = new Map();

  function rateLimited(ip) {
    const current = Date.now();
    let bucket = buckets.get(ip);
    if (!bucket || current > bucket.resetAt) {
      bucket = { count: 0, resetAt: current + 60_000 };
      buckets.set(ip, bucket);
    }
    bucket.count += 1;
    if (buckets.size > 5_000) {
      for (const [key, value] of buckets) {
        if (value.resetAt < current) buckets.delete(key);
      }
    }
    return bucket.count > config.requestLimitPerMinute;
  }

  const server = createServer(async (req, res) => {
    applyCors(req, res, config.allowedOrigins);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-methods': 'GET, OPTIONS',
        'access-control-allow-headers': 'content-type, x-usage-token',
        'access-control-max-age': '600',
      });
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    try {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'method_not_allowed' });
        return;
      }

      if (url.pathname === '/healthz') {
        const entry = credentials.current();
        sendJson(res, 200, {
          ok: true,
          app: config.appName,
          credential: entry
            ? { label: entry.label, expiresAt: new Date(entry.expiresAt).toISOString() }
            : null,
        });
        return;
      }

      if (url.pathname === '/api/ice-servers') {
        if (rateLimited(clientIp(req))) {
          sendJson(res, 429, { error: 'too_many_requests' });
          return;
        }

        const entry = await credentials.ensure();
        const iceServers = await client.getIceServers(entry.apiKey);
        await usage.record(entry.username, { ip: clientIp(req) });

        sendJson(
          res,
          200,
          {
            iceServers,
            ttlSeconds: config.ttlSeconds,
            expiresAt: new Date(entry.expiresAt).toISOString(),
            label: entry.label,
          },
          { 'cache-control': 'no-store' },
        );
        return;
      }

      if (url.pathname === '/api/usage') {
        if (config.usageToken) {
          const token = req.headers['x-usage-token'] ?? url.searchParams.get('token');
          if (token !== config.usageToken) {
            sendJson(res, 401, { error: 'unauthorized' });
            return;
          }
        }

        let totals = null;
        try {
          totals = await client.currentUsage();
        } catch (error) {
          logger.warn?.(`[usage] 获取总用量失败：${error.message}`);
        }

        const local = usage.snapshot();
        const active = credentials
          .list()
          .filter((entry) => entry.expiresAt > now())
          .slice(-2);

        const perCredential = [];
        for (const entry of active) {
          let remote = null;
          try {
            remote = await client.usageForUser(entry.username);
          } catch {
            /* 免费套餐可能不支持按用户查询 */
          }
          const stats = local.find((item) => item.username === entry.username);
          perCredential.push({
            label: entry.label,
            username: entry.username,
            expiresAt: new Date(entry.expiresAt).toISOString(),
            requests: stats?.requests ?? 0,
            firstServedAt: stats?.firstServedAt ? new Date(stats.firstServedAt).toISOString() : null,
            lastServedAt: stats?.lastServedAt ? new Date(stats.lastServedAt).toISOString() : null,
            usageInGB: typeof remote?.usageInGB === 'number' ? remote.usageInGB : null,
          });
        }

        sendJson(res, 200, { totals, credentials: perCredential }, { 'cache-control': 'no-store' });
        return;
      }

      sendJson(res, 404, { error: 'not_found' });
    } catch (error) {
      logger.error?.(`[server] ${url.pathname} 处理失败：${error.message}`);
      const status = error?.status === 401 ? 502 : 502;
      sendJson(res, status, { error: 'upstream_error', message: error.message });
    }
  });

  return { server, config, credentials, usage, client };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  loadEnvFile();
  const config = loadConfig();

  try {
    validateConfig(config);
  } catch (error) {
    console.error(`[turn-service] ${error.message}`);
    console.error('[turn-service] 请复制 .env.example 为 .env 并填写 METERED_APP_NAME / METERED_SECRET_KEY');
    process.exit(1);
  }

  const { server, usage } = await createApp({ config });

  server.listen(config.port, () => {
    console.log(`[turn-service] listening on http://127.0.0.1:${config.port}`);
    console.log(
      `[turn-service] app=${config.appName} ttl=${config.ttlSeconds}s rotateBefore=${config.rotateBeforeSeconds}s`,
    );
  });

  const shutdown = async (signal) => {
    console.log(`[turn-service] ${signal}，正在关闭…`);
    server.close();
    await usage.flush().catch(() => {});
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}
