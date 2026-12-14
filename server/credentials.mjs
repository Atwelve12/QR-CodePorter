/**
 * 凭据管理：创建、持久化、提前轮换。
 *
 * Metered 的凭据最长可能 2 分钟才在全球网络生效，因此：
 * - 服务启动时就把凭据准备好，不在接客时才创建；
 * - 到期前 rotateBeforeSeconds 就换新凭据，旧凭据保留到过期（重叠期）；
 * - 凭据落盘，重启后复用，避免反复创建。
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

function isValidEntry(entry) {
  return (
    entry &&
    typeof entry.username === 'string' &&
    typeof entry.apiKey === 'string' &&
    typeof entry.expiresAt === 'number'
  );
}

export class CredentialManager {
  #entries = [];
  #pending = null;

  constructor(options) {
    this.client = options.client;
    this.ttlSeconds = options.ttlSeconds;
    this.rotateBeforeSeconds = options.rotateBeforeSeconds;
    this.label = options.label;
    this.storeFile = options.storeFile;
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? console;
  }

  async init() {
    await this.#load();
    await this.ensure();
  }

  /** 拿到当前可用凭据；需要时创建或轮换（并发调用会合并成一次）。 */
  async ensure() {
    if (!this.#pending) {
      this.#pending = this.#ensureInternal().finally(() => {
        this.#pending = null;
      });
    }
    return this.#pending;
  }

  /** 当前最晚过期的有效凭据。 */
  current() {
    const now = this.now();
    const alive = this.#entries.filter((entry) => entry.expiresAt > now);
    alive.sort((a, b) => b.expiresAt - a.expiresAt);
    return alive[0] ?? null;
  }

  list() {
    return [...this.#entries];
  }

  async #ensureInternal() {
    const now = this.now();
    const current = this.current();

    if (current && current.expiresAt - now > this.rotateBeforeSeconds * 1000) {
      return current;
    }

    try {
      const created = await this.client.createCredential({
        expiryInSeconds: this.ttlSeconds,
        label: this.label,
      });

      const entry = {
        username: created.username,
        password: created.password,
        apiKey: created.apiKey,
        label: created.label ?? this.label,
        createdAt: now,
        expiresAt: now + this.ttlSeconds * 1000,
      };

      this.#entries.push(entry);
      this.#prune(now);
      await this.#save();
      this.logger.info?.(
        `[credential] 已创建 ${entry.username}，到期 ${new Date(entry.expiresAt).toISOString()}`,
      );
      return entry;
    } catch (error) {
      if (current && current.expiresAt > now) {
        this.logger.warn?.(`[credential] 创建失败，继续使用现有凭据：${error.message}`);
        return current;
      }
      throw error;
    }
  }

  #prune(now) {
    // 保留最近 3 个（含刚过期不久的），其余清理
    const cutoff = now - 6 * 3_600_000;
    this.#entries = this.#entries
      .filter((entry) => entry.expiresAt > cutoff)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(-3);
  }

  async #load() {
    try {
      const raw = await readFile(this.storeFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.entries)) {
        this.#entries = parsed.entries.filter(isValidEntry);
      }
    } catch {
      /* 首次运行没有缓存文件 */
    }
  }

  async #save() {
    await mkdir(dirname(this.storeFile), { recursive: true });
    const tmp = `${this.storeFile}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, entries: this.#entries }, null, 2), 'utf8');
    await rename(tmp, this.storeFile);
  }
}
