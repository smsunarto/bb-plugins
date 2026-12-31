// A bounded cache of web lookups in the plugin's own SQLite database, so a UI
// rendered again (a reload, another device, the same search in a later reply)
// doesn't fetch again. Least recently used entries go first once the cache
// passes its size; expired entries are kept for conditional revalidation
// until then.
import type Database from "better-sqlite3";

/** Append-only migrations for `bb.storage.migrate`. */
export const CACHE_MIGRATIONS: readonly string[] = [
  `CREATE TABLE web_cache (
    key TEXT PRIMARY KEY,
    body BLOB NOT NULL,
    meta TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER NOT NULL
  );
  CREATE INDEX web_cache_used ON web_cache (used_at);`,
];

/** A read moves an entry up the eviction order at most this often, so repeat reads write nothing. */
const TOUCH_MS = 10 * 60_000;

/** Per-row bookkeeping counted against the size cap, so tiny rows can't pile up unbounded. */
const ROW_OVERHEAD = 256;

export interface CacheEntry {
  readonly body: Buffer;
  /** JSON the writer stored beside the body (MIME type, validators, credits). */
  readonly meta: string;
  readonly expired: boolean;
}

interface Row {
  body: Buffer;
  meta: string;
  expires_at: number;
  used_at: number;
}

/** One database's statements, compiled once, and the bytes it holds. */
interface Open {
  readonly get: Database.Statement;
  readonly touch: Database.Statement;
  readonly bytes: Database.Statement;
  readonly put: Database.Statement;
  readonly renew: Database.Statement;
  readonly oldest: Database.Statement;
  readonly remove: Database.Statement;
  total: number;
}

function open(db: Database.Database): Open {
  const { total } = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS total FROM web_cache").get() as {
    total: number;
  };
  return {
    get: db.prepare("SELECT body, meta, expires_at, used_at FROM web_cache WHERE key = ?"),
    touch: db.prepare("UPDATE web_cache SET used_at = ? WHERE key = ?"),
    bytes: db.prepare("SELECT bytes FROM web_cache WHERE key = ?"),
    put: db.prepare(
      `INSERT INTO web_cache (key, body, meta, bytes, expires_at, used_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET body = excluded.body, meta = excluded.meta, bytes = excluded.bytes,
         expires_at = excluded.expires_at, used_at = excluded.used_at`,
    ),
    renew: db.prepare("UPDATE web_cache SET meta = ?, expires_at = ?, used_at = ? WHERE key = ?"),
    oldest: db.prepare("SELECT key, bytes FROM web_cache ORDER BY used_at ASC LIMIT 64"),
    remove: db.prepare("DELETE FROM web_cache WHERE key = ?"),
    total,
  };
}

export class WebCache {
  private readonly opened = new WeakMap<Database.Database, Open>();

  constructor(
    private readonly database: () => Database.Database,
    private readonly maxBytes: number,
    private readonly now: () => number = Date.now,
  ) {}

  private store(): { readonly db: Database.Database; readonly held: Open } {
    const db = this.database();
    let held = this.opened.get(db);
    if (held === undefined) {
      held = open(db);
      this.opened.set(db, held);
    }
    return { db, held };
  }

  get(key: string): CacheEntry | null {
    const { held } = this.store();
    const row = held.get.get(key) as Row | undefined;
    if (row === undefined) return null;
    const now = this.now();
    if (now - row.used_at >= TOUCH_MS) held.touch.run(now, key);
    return { body: row.body, meta: row.meta, expired: row.expires_at <= now };
  }

  put(key: string, body: Buffer, meta: string, ttlMs: number): void {
    const { db, held } = this.store();
    const now = this.now();
    const bytes = body.length + meta.length + ROW_OVERHEAD;
    const replaced = (held.bytes.get(key) as { bytes: number } | undefined)?.bytes ?? 0;
    held.put.run(key, body, meta, bytes, now + ttlMs, now);
    held.total += bytes - replaced;
    this.evict(db, held);
  }

  /** Extends an entry the origin confirmed unchanged (HTTP 304). */
  renew(key: string, meta: string, ttlMs: number): void {
    const now = this.now();
    this.store().held.renew.run(meta, now + ttlMs, now, key);
  }

  /** Total bytes held, as counted against the cap. */
  size(): number {
    return this.store().held.total;
  }

  /** Drops least recently used rows until the cache is back under 80% of its cap. */
  private evict(db: Database.Database, held: Open): void {
    if (held.total <= this.maxBytes) return;
    const target = this.maxBytes * 0.8;
    while (held.total > target) {
      const rows = held.oldest.all() as { key: string; bytes: number }[];
      if (rows.length === 0) return;
      // Counted once the deletes are committed, so a failed transaction leaves the total right.
      held.total = db.transaction(() => {
        let total = held.total;
        for (const row of rows) {
          if (total <= target) break;
          held.remove.run(row.key);
          total -= row.bytes;
        }
        return total;
      })();
    }
  }
}
