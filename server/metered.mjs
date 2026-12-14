/**
 * Metered REST API 客户端（仅服务端使用）。
 * 文档：https://www.metered.ca/docs/llms-turn-server.txt
 *
 * 安全：secretKey 只出现在服务端发往 Metered 的 URL 查询参数里，
 * 报错信息不带请求 URL，避免密钥进入日志或响应。
 */

export class MeteredError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = 'MeteredError';
    this.status = status;
    this.code = code;
  }
}

export class MeteredClient {
  #secretKey;
  #fetcher;
  #timeoutMs;

  constructor({ baseUrl, secretKey, fetcher = fetch, timeoutMs = 8_000 }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.#secretKey = secretKey;
    this.#fetcher = fetcher;
    this.#timeoutMs = timeoutMs;
  }

  /** 创建凭据；expiryInSeconds 决定自动过期时间。 */
  async createCredential({ expiryInSeconds, label }) {
    const query = new URLSearchParams({ secretKey: this.#secretKey });
    const data = await this.#request('POST', `/api/v1/turn/credential?${query}`, {
      expiryInSeconds,
      ...(label ? { label } : {}),
    });
    return assertCredential(data);
  }

  /** 用凭据级 apiKey 换取 ICE 服务器数组（apiKey 本身也不返回给浏览器）。 */
  async getIceServers(apiKey) {
    const query = new URLSearchParams({ apiKey });
    const data = await this.#request('GET', `/api/v1/turn/credentials?${query}`);
    if (!Array.isArray(data)) throw new MeteredError('Metered 返回的 ICE 配置格式不正确', 502);
    return data;
  }

  /** 当前计费周期的总量。 */
  async currentUsage() {
    const query = new URLSearchParams({ secretKey: this.#secretKey });
    return await this.#request('GET', `/api/v1/turn/current_usage?${query}`);
  }

  /** 单个凭据（username）的用量。免费套餐可能不支持，调用方需容错。 */
  async usageForUser(username) {
    const query = new URLSearchParams({ secretKey: this.#secretKey, username });
    return await this.#request('GET', `/api/v1/turn/current_usage_for_user?${query}`);
  }

  async #request(method, path, body) {
    let response;
    try {
      response = await this.#fetcher(`${this.baseUrl}${path}`, {
        method,
        signal: AbortSignal.timeout(this.#timeoutMs),
        ...(body !== undefined
          ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
          : {}),
      });
    } catch (error) {
      throw new MeteredError(
        `无法连接 Metered API：${error instanceof Error ? error.message : String(error)}`,
        502,
      );
    }

    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }

    if (!response.ok) {
      const record = data ?? {};
      throw new MeteredError(
        record.error ?? record.message ?? `Metered API 返回 ${response.status}`,
        response.status,
      );
    }

    return data;
  }
}

function assertCredential(value) {
  const record = value ?? {};
  if (
    typeof record.username !== 'string' ||
    typeof record.password !== 'string' ||
    typeof record.apiKey !== 'string'
  ) {
    throw new MeteredError('Metered 返回的凭据格式不正确', 502);
  }
  return {
    username: record.username,
    password: record.password,
    apiKey: record.apiKey,
    ...(typeof record.expiryInSeconds === 'number' ? { expiryInSeconds: record.expiryInSeconds } : {}),
    ...(typeof record.label === 'string' ? { label: record.label } : {}),
  };
}
