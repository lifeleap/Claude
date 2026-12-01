import { mkdirSync, readFileSync, writeFileSync, readdirSync, existsSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const ID_RE = /^[a-z0-9]{8}$/;
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // 去除易混淆字元

export const isValidId = (id) => ID_RE.test(String(id ?? ''));

function newId() {
  const bytes = randomBytes(8);
  return Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
}

/** 以檔案儲存卡片（MVP）。介面刻意簡單，之後可換成 SQLite 或 PostgreSQL。 */
export class CardStore {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.recent = new Map(); // `${source}:${sourceId}` → { id, at }
    for (const f of existsSync(dir) ? readdirSync(dir) : []) {
      if (!f.endsWith('.json')) continue;
      try {
        const c = JSON.parse(readFileSync(join(dir, f), 'utf8'));
        if (c.listing?.sourceId) this.recent.set(`${c.listing.source}:${c.listing.sourceId}`, { id: c.id, at: Date.parse(c.createdAt) });
      } catch { /* 損壞的檔案略過 */ }
    }
  }

  get(id) {
    if (!isValidId(id)) return null;
    try { return JSON.parse(readFileSync(join(this.dir, `${id}.json`), 'utf8')); } catch { return null; }
  }

  /** 同一個物件在 ttlMs 內重複貼，直接回傳舊卡片，節省外部查詢 */
  findRecent(source, sourceId, ttlMs = 6 * 3600_000) {
    const hit = this.recent.get(`${source}:${sourceId}`);
    return hit && Date.now() - hit.at < ttlMs ? this.get(hit.id) : null;
  }

  /** 覆寫既有卡片（id 與建立時間不變） */
  update(card) {
    if (!isValidId(card.id) || !existsSync(join(this.dir, `${card.id}.json`))) throw new Error('卡片不存在');
    const tmp = join(this.dir, `${card.id}.json.tmp`);
    writeFileSync(tmp, JSON.stringify(card));
    renameSync(tmp, join(this.dir, `${card.id}.json`));
    return card;
  }

  save(card) {
    let id;
    do { id = newId(); } while (existsSync(join(this.dir, `${id}.json`)));
    const full = { ...card, id, createdAt: new Date().toISOString() };
    const tmp = join(this.dir, `${id}.json.tmp`);
    writeFileSync(tmp, JSON.stringify(full));
    renameSync(tmp, join(this.dir, `${id}.json`)); // 先寫暫存再改名，避免讀到寫一半的檔案
    if (full.listing.sourceId) this.recent.set(`${full.listing.source}:${full.listing.sourceId}`, { id, at: Date.now() });
    return full;
  }
}
