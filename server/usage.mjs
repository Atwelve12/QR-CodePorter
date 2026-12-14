/**
 * 用量统计：
 * - 本地：每个凭据被下发了多少次 ICE 配置、首次/最近时间（IP 仅存哈希）
 * - 远端：通过 Metered API 查询每个凭据的真实流量（GB）
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

function hashIp(ip) {
  return createHash('sha256').update(String(ip)).digest('hex').slice(0, 12);
}

export class UsageTracker {
  #items = new Map();
  #timer = null;

  constructor({ storeFile, now = Date.now }) {
    this.storeFile = storeFile;
    this.now = now;
  }

  async init() {
    try {
      const raw = await readFile(this.storeFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.items)) {
        for (const item of parsed.items) {
          if (item && typeof item.username === 'string') this.#items.set(item.username, item);
        }
      }
    } catch {
      /* 首次运行 */
    }
  }

  async record(username, meta = {}) {
    const now = this.now();
    const item = this.#items.get(username) ?? {
      username,
      requests: 0,
      firstServedAt: now,
      lastServedAt: now,
    };

    item.requests += 1;
    item.lastServedAt = now;
    if (meta.ip) item.lastIpHash = hashIp(meta.ip);
    this.#items.set(username, item);

    this.#scheduleSave();
  }

  snapshot() {
    return [...this.#items.values()].sort((a, b) => b.lastServedAt - a.lastServedAt);
  }

  async flush() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    await this.#save();
  }

  #scheduleSave() {
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      void this.#save();
    }, 300);
    this.#timer.unref?.();
  }

  async #save() {
    await mkdir(dirname(this.storeFile), { recursive: true });
    const tmp = `${this.storeFile}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: 1, items: this.snapshot() }, null, 2), 'utf8');
    await rename(tmp, this.storeFile);
  }
}
