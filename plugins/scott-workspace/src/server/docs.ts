// The plugin's documents in SQLite, standing in for the part of Convex's `ctx.db` that yoji's task functions use:
// get, insert, replace, patch, delete and a full read of a table. Each document is its fields as JSON under an id that
// names its table, so a task id can't be mistaken for a project id (Convex's normalizeId).
//
// Every write bumps the revision, which snapshots carry so a client can tell a newer snapshot from an older one, and
// stamps it on the document it wrote (or on a tombstone for a deletion), so `since` can list what changed after it.
import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export type Table = "tasks" | "projects" | "tags";

const PREFIX: Record<Table, string> = { tasks: "t_", projects: "p_", tags: "g_" };
const ID_SHAPE: Record<Table, RegExp> = {
  tasks: /^t_[0-9a-f]{20}$/,
  projects: /^p_[0-9a-f]{20}$/,
  tags: /^g_[0-9a-f]{20}$/,
};

/**
 * Append-only: bb.storage.migrate runs each statement once, by index. yoji's Convex tables become one `documents`
 * table, keyed by table and id; `num` mirrors a task's number for the by_num order.
 */
export const MIGRATIONS = [
  `CREATE TABLE documents (
     id TEXT PRIMARY KEY,
     tbl TEXT NOT NULL CHECK (tbl IN ('tasks', 'projects', 'tags')),
     doc TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     num INTEGER
   );
   CREATE INDEX documents_by_table ON documents (tbl, created_at);
   CREATE TABLE counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);`,
  // Each document and deletion carries the revision that last wrote it, so a client can ask for what changed since the
  // revision it holds instead of the whole store. Rows from before this migration read as revision 0.
  `ALTER TABLE documents ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX documents_by_rev ON documents (rev);
   CREATE TABLE tombstones (id TEXT PRIMARY KEY, tbl TEXT NOT NULL, rev INTEGER NOT NULL);
   CREATE INDEX tombstones_by_rev ON tombstones (rev);`,
  // A deleted document's creation time, so undo brings it back in the same place in every list.
  `ALTER TABLE tombstones ADD COLUMN created_at INTEGER;`,
];

export interface Stored<T> {
  _id: string;
  _creationTime: number;
  fields: T;
}

type Row = { id: string; doc: string; created_at: number };

export class Docs {
  private last = 0;
  constructor(readonly db: Database) {}

  /** The id when it names a document of `table`, else null; like Convex's normalizeId it doesn't check existence. */
  normalizeId(table: Table, id: string): string | null {
    return id.startsWith(PREFIX[table]) ? id : null;
  }

  get<T>(table: Table, id: string): (T & { _id: string; _creationTime: number }) | null {
    if (!this.normalizeId(table, id)) return null;
    const row = this.db
      .prepare<[string, string], Row>(
        "SELECT id, doc, created_at FROM documents WHERE tbl = ? AND id = ?",
      )
      .get(table, id);
    return row ? this.read<T>(row) : null;
  }

  /** Every document in `table`, oldest first. */
  all<T>(table: Table): (T & { _id: string; _creationTime: number })[] {
    return this.db
      .prepare<[string], Row>(
        "SELECT id, doc, created_at FROM documents WHERE tbl = ? ORDER BY created_at, id",
      )
      .all(table)
      .map((row) => this.read<T>(row));
  }

  /** Whether `id` has the shape Docs.newId makes for `table`. */
  static isId(table: Table, id: string): boolean {
    return ID_SHAPE[table].test(id);
  }

  /** A new id for `table`, the shape `isId` accepts. */
  static newId(table: Table): string {
    return PREFIX[table] + randomUUID().replace(/-/g, "").slice(0, 20);
  }

  /**
   * Inserts a document under `id` (a new id when omitted). The id must be unused. A document deleted earlier comes back
   * with its old creation time, so undoing a delete puts it back where it was.
   */
  insert<T extends object>(table: Table, fields: T, id = Docs.newId(table)): string {
    const was = this.db
      .prepare<[string], { created_at: number | null }>(
        "SELECT created_at FROM tombstones WHERE id = ?",
      )
      .get(id)?.created_at;
    // Creation times stay unique and rising, so "oldest first" is stable within one millisecond.
    const created = was ?? (this.last = Math.max(Date.now(), this.last + 1));
    const rev = this.bump();
    this.db
      .prepare(
        "INSERT INTO documents (id, tbl, doc, created_at, num, rev) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, table, JSON.stringify(fields), created, numOf(fields), rev);
    this.db.prepare("DELETE FROM tombstones WHERE id = ?").run(id);
    return id;
  }

  replace<T extends object>(table: Table, id: string, fields: T): void {
    const rev = this.bump();
    this.db
      .prepare("UPDATE documents SET doc = ?, num = ?, rev = ? WHERE tbl = ? AND id = ?")
      .run(JSON.stringify(fields), numOf(fields), rev, table, id);
  }

  /** Sets the given fields; a field set to undefined is removed, as in Convex. */
  patch<T extends object>(table: Table, id: string, patch: Partial<T>): void {
    const cur = this.get<T>(table, id);
    if (!cur) throw new Error(`No ${table} document ${id}`);
    const { _id, _creationTime, ...fields } = cur as T & { _id: string; _creationTime: number };
    void _id;
    void _creationTime;
    const next: Record<string, unknown> = { ...fields, ...patch };
    for (const k of Object.keys(next)) if (next[k] === undefined) delete next[k];
    this.replace(table, id, next);
  }

  delete(table: Table, id: string): void {
    const rev = this.bump();
    const created = this.db
      .prepare<[string, string], { created_at: number }>(
        "SELECT created_at FROM documents WHERE tbl = ? AND id = ?",
      )
      .get(table, id)?.created_at;
    this.db.prepare("DELETE FROM documents WHERE tbl = ? AND id = ?").run(table, id);
    this.db
      .prepare(
        "INSERT INTO tombstones (id, tbl, rev, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET rev = excluded.rev, created_at = excluded.created_at",
      )
      .run(id, table, rev, created ?? null);
  }

  counter(name: string): number | null {
    return (
      this.db
        .prepare<[string], { value: number }>("SELECT value FROM counters WHERE name = ?")
        .get(name)?.value ?? null
    );
  }

  setCounter(name: string, value: number): void {
    this.db
      .prepare(
        "INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
      )
      .run(name, value);
  }

  /** The highest task number stored. */
  topNum(): number {
    return (
      this.db
        .prepare<[], { n: number | null }>(
          "SELECT MAX(num) AS n FROM documents WHERE tbl = 'tasks'",
        )
        .get()?.n ?? 0
    );
  }

  /** How many writes the store has seen; a snapshot carries it so clients can order snapshots. */
  revision(): number {
    return this.counter("revision") ?? 0;
  }

  /** Runs `fn` as one SQLite transaction: everything it writes lands, or nothing does. */
  transaction<R>(fn: () => R): R {
    return this.db.transaction(fn)();
  }

  /** The documents of `table` written after revision `since`, oldest first. */
  since<T>(table: Table, since: number): (T & { _id: string; _creationTime: number })[] {
    return this.db
      .prepare<[string, number], Row>(
        "SELECT id, doc, created_at FROM documents WHERE tbl = ? AND rev > ? ORDER BY created_at, id",
      )
      .all(table, since)
      .map((row) => this.read<T>(row));
  }

  /** The ids deleted after revision `since`, by table. */
  deletedSince(since: number): { id: string; table: Table }[] {
    return this.db
      .prepare<[number], { id: string; tbl: Table }>("SELECT id, tbl FROM tombstones WHERE rev > ?")
      .all(since)
      .map((r) => ({ id: r.id, table: r.tbl }));
  }

  /** Moves the revision on by one and returns it. */
  private bump(): number {
    const rev = this.revision() + 1;
    this.setCounter("revision", rev);
    return rev;
  }

  private read<T>(row: Row): T & { _id: string; _creationTime: number } {
    return { ...(JSON.parse(row.doc) as T), _id: row.id, _creationTime: row.created_at };
  }
}

const numOf = (fields: object): number | null => {
  const num = (fields as { num?: unknown }).num;
  return typeof num === "number" ? num : null;
};
