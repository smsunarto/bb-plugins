// The plugin's documents in SQLite, standing in for the part of Convex's `ctx.db` that yoji's task functions use:
// get, insert, replace, patch, delete and a full read of a table. Each document is its fields as JSON under an id that
// names its table, so a task id can't be mistaken for a project id (Convex's normalizeId).
//
// Every write bumps the revision, which snapshots carry so a client can tell a newer snapshot from an older one.
import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

export type Database = ReturnType<BbPluginApi["storage"]["database"]>;
export type Table = "tasks" | "projects" | "tags";

const PREFIX: Record<Table, string> = { tasks: "t_", projects: "p_", tags: "g_" };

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

  /** A new id for `table`, the shape `isId` accepts. */
  static newId(table: Table): string {
    return PREFIX[table] + randomUUID().replace(/-/g, "").slice(0, 20);
  }

  /** Inserts a document under `id` (a new id when omitted). The id must be unused. */
  insert<T extends object>(table: Table, fields: T, id = Docs.newId(table)): string {
    // Creation times stay unique and rising, so "oldest first" is stable within one millisecond.
    const created = (this.last = Math.max(Date.now(), this.last + 1));
    this.db
      .prepare("INSERT INTO documents (id, tbl, doc, created_at, num) VALUES (?, ?, ?, ?, ?)")
      .run(id, table, JSON.stringify(fields), created, numOf(fields));
    this.bump();
    return id;
  }

  replace<T extends object>(table: Table, id: string, fields: T): void {
    this.db
      .prepare("UPDATE documents SET doc = ?, num = ? WHERE tbl = ? AND id = ?")
      .run(JSON.stringify(fields), numOf(fields), table, id);
    this.bump();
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
    this.db.prepare("DELETE FROM documents WHERE tbl = ? AND id = ?").run(table, id);
    this.bump();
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

  private bump(): void {
    this.setCounter("revision", this.revision() + 1);
  }

  private read<T>(row: Row): T & { _id: string; _creationTime: number } {
    return { ...(JSON.parse(row.doc) as T), _id: row.id, _creationTime: row.created_at };
  }
}

const numOf = (fields: object): number | null => {
  const num = (fields as { num?: unknown }).num;
  return typeof num === "number" ? num : null;
};
