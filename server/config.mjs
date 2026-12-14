/** 配置加载：全部来自环境变量，密钥绝不写入代码或返回给浏览器。 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** 极简 .env 读取（不覆盖已存在的环境变量），避免引入 dotenv 依赖。 */
export function loadEnvFile(path = resolve(process.cwd(), '.env')) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return;
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = value;
  }
}

function toPositiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function loadConfig(env = process.env) {
  const appName = (env.METERED_APP_NAME ?? '').trim();
  const secretKey = (env.METERED_SECRET_KEY ?? '').trim();
  const ttlSeconds = toPositiveInt(env.CREDENTIAL_TTL_SECONDS, 86_400); // 默认 24 小时
  const requestedRotateBefore = toPositiveInt(env.ROTATE_BEFORE_SECONDS, Math.floor(ttlSeconds / 2));

  return {
    appName,
    secretKey,
    baseUrl: (env.METERED_BASE_URL ?? (appName ? `https://${appName}.metered.live` : '')).replace(
      /\/+$/,
      '',
    ),
    port: toPositiveInt(env.PORT, 8787),
    ttlSeconds,
    // 提前轮换，保证会话中途不会因过期断线
    rotateBeforeSeconds: Math.min(requestedRotateBefore, Math.max(0, ttlSeconds - 1)),
    label: (env.CREDENTIAL_LABEL ?? 'qr-codeporter').trim() || 'qr-codeporter',
    allowedOrigins: (env.ALLOWED_ORIGINS ?? '*')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean),
    usageToken: (env.USAGE_TOKEN ?? '').trim(),
    dataDir: (env.DATA_DIR ?? '.data').trim() || '.data',
    requestLimitPerMinute: toPositiveInt(env.RATE_LIMIT_PER_MINUTE, 60),
    timeoutMs: toPositiveInt(env.METERED_TIMEOUT_MS, 8_000),
  };
}

export function validateConfig(config) {
  const problems = [];
  if (!config.appName) problems.push('METERED_APP_NAME 未设置');
  else if (/^your_?app_?name$/i.test(config.appName)) {
    problems.push('METERED_APP_NAME 仍是占位符 YOUR_APP_NAME');
  }
  if (!config.secretKey) problems.push('METERED_SECRET_KEY 未设置');
  if (!config.baseUrl) problems.push('无法推导 Metered API 地址');
  if (problems.length > 0) throw new Error(`配置有误：${problems.join('；')}`);
}
