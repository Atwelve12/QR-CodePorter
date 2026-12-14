import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, validateConfig } from './config.mjs';
import { createApp } from './index.mjs';

const silentLogger = { info() {}, warn() {}, error() {} };

async function startFakeMetered() {
  const state = { created: 0, requests: [] };

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://fake');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'POST' && url.pathname === '/api/v1/turn/credential') {
      if (url.searchParams.get('secretKey') !== 'test-secret') {
        json(401, { error: 'invalid secret key' });
        return;
      }
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {};
        state.created += 1;
        state.requests.push({ path: url.pathname, body });
        const index = state.created;
        json(200, {
          username: `user-${index}`,
          password: `pass-${index}`,
          apiKey: `key-${index}`,
          expiryInSeconds: body.expiryInSeconds,
          label: body.label,
        });
      });
      return;
    }

    if (url.pathname === '/api/v1/turn/credentials') {
      if (!url.searchParams.get('apiKey')) {
        json(400, { error: 'missing api key' });
        return;
      }
      json(200, [
        { urls: 'stun:stun.relay.metered.ca:80' },
        { urls: 'turn:global.relay.metered.ca:80', username: 'user-x', credential: 'pass-x' },
      ]);
      return;
    }

    if (url.pathname === '/api/v1/turn/current_usage') {
      json(200, { quotaInGB: 20, usageInGB: 1.25, overageInGB: 0 });
      return;
    }

    if (url.pathname === '/api/v1/turn/current_usage_for_user') {
      json(200, { usageInGB: 0.5 });
      return;
    }

    json(404, { error: 'not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { state, server, url: `http://127.0.0.1:${server.address().port}` };
}

async function startApp({ fakeUrl, dataDir, now, env = {} }) {
  const config = loadConfig({
    METERED_APP_NAME: 'demoapp',
    METERED_SECRET_KEY: 'test-secret',
    METERED_BASE_URL: fakeUrl,
    DATA_DIR: dataDir,
    RATE_LIMIT_PER_MINUTE: '1000',
    ALLOWED_ORIGINS: 'https://app.example',
    ...env,
  });
  const app = await createApp({ config, now, logger: silentLogger });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  return { ...app, base: `http://127.0.0.1:${app.server.address().port}` };
}

describe('TURN 凭据服务', () => {
  let fake;
  let dataDir;
  let app;

  beforeEach(async () => {
    fake = await startFakeMetered();
    dataDir = await mkdtemp(join(tmpdir(), 'porter-turn-'));
    app = await startApp({ fakeUrl: fake.url, dataDir });
  });

  afterEach(async () => {
    await new Promise((resolve) => app.server.close(resolve));
    await new Promise((resolve) => fake.server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  });

  it('下发 ICE 配置，且不泄漏 secretKey / apiKey', async () => {
    const response = await fetch(`${app.base}/api/ice-servers`);
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(Array.isArray(body.iceServers)).toBe(true);
    expect(body.iceServers.length).toBe(2);
    expect(body.ttlSeconds).toBe(86_400);
    expect(typeof body.expiresAt).toBe('string');

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain('test-secret');
    expect(serialized).not.toContain('key-1');
  });

  it('复用同一凭据，不会每次请求都新建', async () => {
    await fetch(`${app.base}/api/ice-servers`);
    await fetch(`${app.base}/api/ice-servers`);
    expect(fake.state.created).toBe(1);
  });

  it('创建凭据时传入 24 小时有效期与标签', async () => {
    await fetch(`${app.base}/api/ice-servers`);
    expect(fake.state.requests[0].body.expiryInSeconds).toBe(86_400);
    expect(fake.state.requests[0].body.label).toBe('qr-codeporter');
  });

  it('到期前自动轮换，旧凭据保留在重叠期', async () => {
    let clock = 1_700_000_000_000;
    const rotatingDir = await mkdtemp(join(tmpdir(), 'porter-turn-rotate-'));
    const rotating = await startApp({
      fakeUrl: fake.url,
      dataDir: rotatingDir,
      now: () => clock,
    });

    try {
      expect(rotating.credentials.list()).toHaveLength(1);

      // 距离过期只剩 1 秒 → 触发轮换
      clock += 86_400_000 - 1_000;
      const response = await fetch(`${rotating.base}/api/ice-servers`);
      expect(response.status).toBe(200);

      const entries = rotating.credentials.list();
      expect(entries.length).toBeGreaterThanOrEqual(2);
      const current = rotating.credentials.current();
      expect(current.expiresAt).toBeGreaterThan(entries[0].expiresAt);
    } finally {
      await new Promise((resolve) => rotating.server.close(resolve));
      await rm(rotatingDir, { recursive: true, force: true });
    }
  });

  it('用量接口返回本地请求数与 Metered 真实用量', async () => {
    await fetch(`${app.base}/api/ice-servers`);
    await fetch(`${app.base}/api/ice-servers`);

    const response = await fetch(`${app.base}/api/usage`);
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.totals).toEqual({ quotaInGB: 20, usageInGB: 1.25, overageInGB: 0 });
    expect(body.credentials).toHaveLength(1);
    expect(body.credentials[0].requests).toBeGreaterThanOrEqual(2);
    expect(body.credentials[0].usageInGB).toBe(0.5);
    expect(body.credentials[0].lastServedAt).toBeTruthy();
  });

  it('设置了 USAGE_TOKEN 时用量接口需要令牌', async () => {
    const guardedDir = await mkdtemp(join(tmpdir(), 'porter-turn-token-'));
    const guarded = await startApp({
      fakeUrl: fake.url,
      dataDir: guardedDir,
      env: { USAGE_TOKEN: 's3cret' },
    });

    try {
      expect((await fetch(`${guarded.base}/api/usage`)).status).toBe(401);
      expect(
        (await fetch(`${guarded.base}/api/usage`, { headers: { 'x-usage-token': 's3cret' } })).status,
      ).toBe(200);
    } finally {
      await new Promise((resolve) => guarded.server.close(resolve));
      await rm(guardedDir, { recursive: true, force: true });
    }
  });

  it('按来源设置 CORS 头', async () => {
    const allowed = await fetch(`${app.base}/api/ice-servers`, {
      headers: { origin: 'https://app.example' },
    });
    expect(allowed.headers.get('access-control-allow-origin')).toBe('https://app.example');

    const denied = await fetch(`${app.base}/api/ice-servers`, {
      headers: { origin: 'https://evil.example' },
    });
    expect(denied.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('超出频率限制返回 429', async () => {
    const limitedDir = await mkdtemp(join(tmpdir(), 'porter-turn-rate-'));
    const limited = await startApp({
      fakeUrl: fake.url,
      dataDir: limitedDir,
      env: { RATE_LIMIT_PER_MINUTE: '2' },
    });

    try {
      expect((await fetch(`${limited.base}/api/ice-servers`)).status).toBe(200);
      expect((await fetch(`${limited.base}/api/ice-servers`)).status).toBe(200);
      expect((await fetch(`${limited.base}/api/ice-servers`)).status).toBe(429);
    } finally {
      await new Promise((resolve) => limited.server.close(resolve));
      await rm(limitedDir, { recursive: true, force: true });
    }
  });

  it('健康检查返回凭据到期时间', async () => {
    const response = await fetch(`${app.base}/healthz`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.ok).toBe(true);
    expect(body.app).toBe('demoapp');
    expect(body.credential.expiresAt).toBeTruthy();
  });

  it('拒绝占位符 app 名称与缺失密钥', () => {
    expect(() =>
      validateConfig(
        loadConfig({ METERED_APP_NAME: 'YOUR_APP_NAME', METERED_SECRET_KEY: 'x' }),
      ),
    ).toThrow(/占位符/);

    expect(() => validateConfig(loadConfig({ METERED_APP_NAME: 'demoapp' }))).toThrow(/SECRET_KEY/);
  });
});
