// The plugin's documents in SQLite, standing in for the part of Convex's `ctx.db` that yoji's task functions use:
// get, insert, replace, patch, delete and a full read of a table. Each document is its fields as JSON under an id that
// names its table, so a task id can't be mistaken for a project id (Convex's normalizeId).
//
// Every write bumps the revision, which snapshots carry so a client can tell a newer snapshot from an older one, and
// stamps it on the document it wrote (or on a tombstone for a deletion), so `since` can list what changed after it.
//
// Versions. A document's `rev` is its row version: it changes on every write and is never reused, so undo compares it
// (undo.ts) instead of the document's content. A task's title and description each carry one number too, the field
// revision (`title_rev`, `notes_rev`): assigned here, raised by every write that changes the text and by every
// accepted save of the field even when it holds the same text (`saving`), so it only rises and no two writes share
// one. A text save names the revision it may replace and nothing else (lib.ts), so the same text written back later
// can't pass for the one a window saw, and a request that arrives late can't pass once anything was saved since.
//
// Write ids are for idempotency only, never versions. The first run of a client write id stores its result
// (`writes`), and a request naming it again gets that result back and writes nothing, so a resent request learns what
// its first run did. A tombstone keeps the id of the write that deleted the document, so a window can tell its own
// deletions from another window's.
import { WRITES_KEPT } from "../shared/limits";
import { randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { PREFIX as TASK_PREFIX, type ChecklistItem, type FieldVersions } from "../shared/types";
import { withSubtaskIds } from "../shared/ops";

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
/** A trashed copy as "Recently removed" lists it. */
export interface TrashRow {
  seq: number;
  id: string;
  table: Table;
  name: string;
  num: number | null;
  trashedAt: number;
  /** removed: taken out of the store; replaced: a version written over, the document living on. */
  kind: "removed" | "replaced";
}

/** What a trash_items row holds (migration 12): see there. */
export type CopyKind = "trashed" | "overwritten" | "reinserted";

/** A kept copy: a document's fields as they were, and the row versions the write that kept it found and left. */
export interface KeptCopy {
  seq: number;
  id: string;
  table: Table;
  fields: Record<string, unknown>;
  tagIds: string[] | null;
  kind: CopyKind;
  rev: number | null;
  fromRev: number | null;
}
type KeptRow = {
  seq: number;
  id: string;
  tbl: Table;
  doc: string;
  tag_ids: string | null;
  kind: CopyKind;
  rev: number | null;
  from_rev: number | null;
};
/**
 * A task as stored: every subtask with an id of its own (ops.ts withSubtaskIds), so every subtask write can name one.
 * Whatever writes a task goes through here; a subtask without one (a copy kept before ids) gets a new one.
 */
function subtaskIdsIn<T extends object>(fields: T): T {
  const list = (fields as { checklist?: unknown }).checklist;
  if (!Array.isArray(list)) return fields;
  const ids = withSubtaskIds(list as ChecklistItem[]);
  return ids === list ? fields : { ...fields, checklist: ids };
}

/** How many kept copies the subtask-id migration reads at once (Docs.giveSubtaskIds). */
const COPY_PAGE = 200;

/** A subtask's fields but its id, to tell two versions of one subtask apart from others. */
const fieldsKey = (x: ChecklistItem): string => JSON.stringify({ ...x, id: undefined });

/**
 * `list`, a copy kept before subtask ids, with the ids `versions` (the task's newer versions, newest first) gave the
 * same subtasks: first each subtask alike in every field, then by text for the rest, each id once. A subtask no newer
 * version holds gets a new id. Only the one-time migration matches; no write does.
 */
export function idsFromVersions(
  list: readonly ChecklistItem[],
  versions: readonly ChecklistItem[],
): ChecklistItem[] {
  // Each version's ids by its fields and by its text, in order, so a subtask is matched by lookup, not by a scan.
  const byFields = new Map<string, string[]>(),
    byText = new Map<string, string[]>();
  const add = (m: Map<string, string[]>, k: string, id: string) => {
    const ids = m.get(k);
    if (ids) ids.push(id);
    else m.set(k, [id]);
  };
  for (const v of versions)
    if (v.id) {
      add(byFields, fieldsKey(v), v.id);
      add(byText, v.text, v.id);
    }
  const used = new Set<string>();
  // The first id of `ids` not taken yet, taken; the ones passed over are taken already, so they go too.
  const take = (ids: string[] | undefined) => {
    for (let id = ids?.shift(); id !== undefined; id = ids!.shift())
      if (!used.has(id)) {
        used.add(id);
        return id;
      }
    return undefined;
  };
  const ids = list.map((x) => take(byFields.get(fieldsKey(x))));
  list.forEach((x, i) => (ids[i] ??= take(byText.get(x.text))));
  return withSubtaskIds(list.map((x, i) => ({ ...x, id: ids[i] })));
}

const kept = (r: KeptRow): KeptCopy => ({
  seq: r.seq,
  id: r.id,
  table: r.tbl,
  fields: JSON.parse(r.doc) as Record<string, unknown>,
  tagIds: r.tag_ids === null ? null : (JSON.parse(r.tag_ids) as string[]),
  kind: r.kind,
  rev: r.rev,
  fromRev: r.from_rev,
});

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
  // Field versions for a task's title and description, and the write that made each tombstone (see the header). Rows
  // from before start at a version named after their row revision.
  `ALTER TABLE documents ADD COLUMN title_ver TEXT;
   ALTER TABLE documents ADD COLUMN notes_ver TEXT;
   ALTER TABLE tombstones ADD COLUMN wid TEXT;
   UPDATE documents SET title_ver = 'r' || rev, notes_ver = 'r' || rev WHERE tbl = 'tasks';`,
  // Which tasks name each project and tag, indexed, so undo can ask whether any task still uses one without reading
  // every task (anyTaskNames). Kept by every task write (Docs.index).
  `CREATE TABLE task_refs (task TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('project', 'tag')), name TEXT NOT NULL, PRIMARY KEY (kind, name, task));
   CREATE INDEX task_refs_by_task ON task_refs (task);
   INSERT OR IGNORE INTO task_refs (task, kind, name)
     SELECT id, 'project', json_extract(doc, '$.project') FROM documents
     WHERE tbl = 'tasks' AND json_type(doc, '$.project') = 'text';
   INSERT OR IGNORE INTO task_refs (task, kind, name)
     SELECT documents.id, 'tag', tags.value FROM documents, json_each(documents.doc, '$.tags') AS tags
     WHERE documents.tbl = 'tasks' AND tags.type = 'text';`,
  // Field versions the server assigns (the revision that last changed each text), beside the client write that made
  // them; and the client write ids already applied, so none is applied twice. Replaces migration 3's title_ver and
  // notes_ver, which named a field's version after the client's id; a write id there carries over as the field's.
  `ALTER TABLE documents ADD COLUMN title_rev INTEGER;
   ALTER TABLE documents ADD COLUMN notes_rev INTEGER;
   ALTER TABLE documents ADD COLUMN title_wid TEXT;
   ALTER TABLE documents ADD COLUMN notes_wid TEXT;
   UPDATE documents SET title_rev = rev, notes_rev = rev,
     title_wid = CASE WHEN substr(title_ver, 1, 2) = 'w_' THEN title_ver END,
     notes_wid = CASE WHEN substr(notes_ver, 1, 2) = 'w_' THEN notes_ver END
   WHERE tbl = 'tasks';
   CREATE TABLE writes (wid TEXT PRIMARY KEY, rev INTEGER NOT NULL);
   CREATE INDEX writes_by_rev ON writes (rev);`,
  // A write id stops being a version: the result of each write's first run is kept for its replays instead, and the
  // write ids migrations 3 and 5 kept beside a field are cleared, so none can stand for a version again. Writes from
  // before have no stored result, so a replay of one is refused rather than answered with a later revision.
  `ALTER TABLE writes ADD COLUMN result TEXT;
   UPDATE documents SET title_wid = NULL, notes_wid = NULL WHERE title_wid IS NOT NULL OR notes_wid IS NOT NULL;`,
  // Kept results are bounded in bytes too (RESULTS_KEPT_BYTES): the oldest are dropped first, found by this index, and
  // their total is a counter kept beside the revision.
  `CREATE INDEX writes_with_result ON writes (rev) WHERE result IS NOT NULL;
   INSERT INTO counters (name, value)
     SELECT 'resultBytes', COALESCE(SUM(LENGTH(CAST(result AS BLOB))), 0) FROM writes WHERE result IS NOT NULL
     ON CONFLICT (name) DO UPDATE SET value = excluded.value;`,
  // Receipts kept before results were bounded (and before replies named only the fields a write wrote) are forgotten,
  // safely: the revision moves past the whole window (WRITES_KEPT + 1) first, so every id made before now reads as too
  // old to tell (Docs.expired) and its replay is refused rather than run again or answered in the old shape.
  `UPDATE counters SET value = value + 50001 WHERE name = 'revision';
   DELETE FROM writes;
   UPDATE counters SET value = 0 WHERE name = 'resultBytes';`,
  // Documents an undo took away (undoing a create): kept whole, out of every view, until they're restored (`untrash`).
  `CREATE TABLE trash (id TEXT PRIMARY KEY, tbl TEXT NOT NULL, doc TEXT NOT NULL, trashed_at INTEGER NOT NULL);`,
  // Each time a document goes to the trash it gets a row of its own (`seq`), so a second copy under one id never
  // replaces the first. A trashed task keeps the ids of the tags it named (`tag_ids`), so Restore links each tag as it's
  // named now and never a tag that took an old name. Rows from before name their tags as they're named at this
  // migration.
  `CREATE TABLE trash_items (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, tbl TEXT NOT NULL, doc TEXT NOT NULL, tag_ids TEXT, trashed_at INTEGER NOT NULL);
   CREATE INDEX trash_items_by_id ON trash_items (id);
   INSERT INTO trash_items (id, tbl, doc, tag_ids, trashed_at)
     SELECT trash.id, trash.tbl, trash.doc,
       CASE WHEN trash.tbl = 'tasks' THEN (
         SELECT json_group_array(tags.id) FROM json_each(trash.doc, '$.tags') AS named
         JOIN documents AS tags ON tags.tbl = 'tags' AND json_extract(tags.doc, '$.name') = named.value
       ) END,
       trash.trashed_at
     FROM trash ORDER BY trash.trashed_at, trash.id;
   DROP TABLE trash;`,
  // Migration 10 can't change (bb checks each applied statement), so this mends what it got wrong for copies trashed
  // before it: every row here now is one of those (`legacy`), and a Restore naming only an id, as one from before
  // migration 10 does, takes that copy (Docs.trashed). Their tags are named again by id, in their order, from the tags
  // in the store or in the trash (a tag trashed beside its task included), without reading the tags once per row.
  `ALTER TABLE trash_items ADD COLUMN legacy INTEGER NOT NULL DEFAULT 0;
   UPDATE trash_items SET legacy = 1;
   CREATE INDEX IF NOT EXISTS documents_tag_names ON documents (json_extract(doc, '$.name')) WHERE tbl = 'tags';
   CREATE TABLE m11_tags (name TEXT PRIMARY KEY, id TEXT NOT NULL);
   INSERT OR IGNORE INTO m11_tags (name, id)
     SELECT json_extract(doc, '$.name'), id FROM documents WHERE tbl = 'tags';
   INSERT OR IGNORE INTO m11_tags (name, id)
     SELECT json_extract(doc, '$.name'), id FROM trash_items WHERE tbl = 'tags' ORDER BY seq DESC;
   UPDATE trash_items SET tag_ids = (
     SELECT json_group_array(m11_tags.id ORDER BY named.key)
     FROM json_each(trash_items.doc, '$.tags') AS named JOIN m11_tags ON m11_tags.name = named.value
   ) WHERE tbl = 'tasks' AND json_array_length(doc, '$.tags') > 0;
   DROP TABLE m11_tags;`,
  // What an undo, a redo or a Restore writes over or brings back is kept here too, so Redo and "Recently removed or
  // replaced" work from the server whatever the page heard: `kind` is trashed (taken out of the store), overwritten (a
  // version written over; the document lives on) or reinserted (brought back by an undo; Redo takes it out again).
  // `wid` is the write that kept it, `rev` the document's row version that write left and `from_rev` the one it found,
  // so Redo writes only over what that write left. And the tag ids migration 11 named again from tag names, where
  // migration 10 had named them all already (kept by beforeMigrations in m12_keep), go back.
  `ALTER TABLE trash_items ADD COLUMN kind TEXT NOT NULL DEFAULT 'trashed';
   ALTER TABLE trash_items ADD COLUMN wid TEXT;
   ALTER TABLE trash_items ADD COLUMN rev INTEGER;
   ALTER TABLE trash_items ADD COLUMN from_rev INTEGER;
   CREATE INDEX trash_items_by_wid ON trash_items (wid) WHERE wid IS NOT NULL;
   CREATE TABLE IF NOT EXISTS m12_keep (seq INTEGER PRIMARY KEY, tag_ids TEXT NOT NULL);
   UPDATE trash_items SET tag_ids = (SELECT tag_ids FROM m12_keep WHERE m12_keep.seq = trash_items.seq)
     WHERE seq IN (SELECT seq FROM m12_keep);
   DROP TABLE m12_keep;`,
];

/** A tag as beforeMigrations finds it: live, or in the trash (`gone`) with the revision that took it out. */
export interface TagThen {
  id: string;
  name: string;
  gone: number;
  /** Live: the document's last revision. Trashed: the revision that trashed it (its tombstone), if known. */
  rev: number | null;
  /** Live: when it was made. */
  at: number | null;
}

/**
 * The tag ids a copy keeps through migration 11 (beforeMigrations). Every id migration 10 recorded that still names a
 * tag, in the store or the trash, is kept, however that tag is named now. A list shorter than the copy's names is one
 * migration 10 couldn't finish; each name with no recorded id links only the one tag that held that name when the task
 * was trashed (`task`: the revision and time its tombstone has): a trashed tag taken out after the task, or a live tag
 * that existed then. None, or more than one, and the name is left out: a tag with the name now may be a different one.
 */
export function keptTagIds(
  named: string[],
  ids: string[],
  tags: TagThen[],
  task: { rev: number | null; at: number | null } = { rev: null, at: null },
): string[] {
  const byId = new Map(tags.map((g) => [g.id, g]));
  const out = [...new Set(ids.filter((g) => byId.has(g)))];
  if (ids.length >= named.length) return out;
  const then = (g: TagThen) =>
    g.gone
      ? g.rev !== null && task.rev !== null && g.rev > task.rev
      : (g.rev !== null && task.rev !== null && g.rev < task.rev) ||
        (g.at !== null && task.at !== null && g.at <= task.at);
  // In the order of the copy's names; a recorded id whose tag is named otherwise now keeps its place after them.
  const placed: string[] = [];
  for (const name of new Set(named)) {
    const kept = out.find((g) => byId.get(g)!.name === name);
    const found = kept
      ? [kept]
      : [...new Set(tags.filter((g) => g.name === name && then(g)).map((g) => g.id))];
    if (found.length === 1 && !placed.includes(found[0]!)) placed.push(found[0]!);
  }
  return [...placed, ...out.filter((g) => !placed.includes(g))];
}

/**
 * Runs before bb.storage.migrate. Migration 10 can't change (bb checks applied statements), and it looks a trashed
 * task's tags up by name once per row; on a store it hasn't run on yet, an index on tag names (which migration 11 keeps)
 * and fresh table statistics let it look each one up instead. Does nothing on a new store or one past migration 10.
 */
export function beforeMigrations(db: Database): void {
  const has = (name: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  const applied = (id: number) =>
    has("_bb_migrations") && !!db.prepare("SELECT 1 FROM _bb_migrations WHERE id = ?").get(id);
  if (!has("documents")) return;
  if (has("trash") && !applied(10) && db.prepare("SELECT 1 FROM trash LIMIT 1").get())
    db.exec(
      "CREATE INDEX IF NOT EXISTS documents_tag_names ON documents (json_extract(doc, '$.name')) WHERE tbl = 'tags'; ANALYZE documents;",
    );
  // Migration 11 names every task copy's tags again from their names. Migration 12 puts back what this keeps instead,
  // for every copy whose tag ids migration 10 recorded (keptTagIds).
  if (has("trash_items") && !applied(11)) {
    db.exec("CREATE TABLE IF NOT EXISTS m12_keep (seq INTEGER PRIMARY KEY, tag_ids TEXT NOT NULL)");
    const tags = db
      .prepare(
        `SELECT id, json_extract(doc, '$.name') AS name, 0 AS gone, rev, created_at AS at FROM documents WHERE tbl = 'tags'
         UNION ALL SELECT trash_items.id, json_extract(trash_items.doc, '$.name'), 1, (SELECT rev FROM tombstones WHERE tombstones.id = trash_items.id), NULL
         FROM trash_items WHERE tbl = 'tags'`,
      )
      .all() as TagThen[];
    const rows = db
      .prepare(
        `SELECT seq, doc, tag_ids, t.rev, t.created_at AS at FROM trash_items
         LEFT JOIN tombstones AS t ON t.id = trash_items.id
         WHERE trash_items.tbl = 'tasks' AND tag_ids IS NOT NULL AND json_valid(tag_ids) AND json_type(tag_ids) = 'array'`,
      )
      .all() as {
      seq: number;
      doc: string;
      tag_ids: string;
      rev: number | null;
      at: number | null;
    }[];
    const keep = db.prepare("INSERT OR REPLACE INTO m12_keep (seq, tag_ids) VALUES (?, ?)");
    for (const r of rows) {
      const named = (JSON.parse(r.doc) as { tags?: unknown }).tags;
      const ids = JSON.parse(r.tag_ids) as unknown[];
      if (!Array.isArray(named) || !ids.every((x) => typeof x === "string")) continue;
      keep.run(r.seq, JSON.stringify(keptTagIds(named as string[], ids as string[], tags, r)));
    }
  }
}

/**
 * How many revisions a used client write id, and its result, is remembered for (shared/limits.ts). Every write that
 * names an id moves the revision (`advance`), so this bounds how many ids are kept, not only how old they are.
 * Migration 8 moves the revision by this plus one.
 */
export { WRITES_KEPT };
/** The largest result kept for replays, in UTF-8 bytes; a write whose result is larger has its replays refused instead. */
export const RESULT_KEPT = 64 * 1024;
/** The most bytes of results kept in all; past it the oldest results go, and their writes' replays are refused. */
export const RESULTS_KEPT_BYTES = 8 * 1024 * 1024;

/** How long write ids and results are kept; tests make the window small. */
export interface WriteLimits {
  writes: number;
  resultBytes: number;
  totalBytes: number;
}

const utf8 = new TextEncoder();

/**
 * The store revision a client write id says its page had read when it made the id (`wr_<rev>_<random>`, data.ts
 * newWid), or null for an id in any form an earlier server took (`w_…`, validators.ts writeId), which names none: a
 * caller of that server may have chosen any id that form allows.
 */
export function seenBy(wid: string): number | null {
  const m = /^wr_(\d{1,10})_[0-9a-f]{20}$/.exec(wid);
  return m ? Number(m[1]) : null;
}

/**
 * An id in the form the version-7 and version-8 writers stamped (`w_<rev>s<random>`). Those writers accepted ids
 * stamped ahead of the store, and migration 8 forgot their receipts, so no revision cutoff covers them all: a first use
 * of one is refused outright. Their replays, where a receipt is still kept, are answered as before.
 */
const STAMPED_BEFORE = /^w_\d{1,10}s[0-9a-f]{20}$/;

/** What the client reads of a document besides its fields: its row version, and a task's field revisions. */
export interface Versioned {
  _rev: number;
  _v?: FieldVersions;
}

/** A task's field revisions, as numbers: what a save's reply carries for each task whose text it wrote. */
export type TextRevisions = Record<TextField, number>;
/** The field revisions a write left for the text fields it wrote: only those, never one it didn't write. */
export type WrittenRevisions = Partial<TextRevisions>;
export type TextField = (typeof TEXT_FIELDS)[number];

export interface Stored<T> {
  _id: string;
  _creationTime: number;
  fields: T;
}

type Row = { id: string; doc: string; created_at: number };
type VersionRow = { rev: number; title_rev: number | null; notes_rev: number | null };
type VersionedRow = Row & VersionRow;
const VERSION_COLUMNS = "rev, title_rev, notes_rev";

const TEXT_FIELDS = ["title", "notes"] as const;

/** A prepared statement, as Docs uses one. */
type Stmt<P extends unknown[], R> = {
  get(...params: P): R | undefined;
  all(...params: P): R[];
  run(...params: P): unknown;
};

export class Docs {
  private last = 0;
  /** The client write id of the write running now, or null; a tombstone it leaves records it (see the header). */
  writer: string | null = null;
  /** Each document's row version before the running transaction first wrote it, by `table:id`. */
  private prior = new Map<string, number>();
  /** Text fields the running transaction saves explicitly, by task: their revision rises even when the text doesn't change. */
  private saves = new Map<string, Set<TextField>>();
  /** The text fields whose revisions the running transaction moved, by task. */
  private texts = new Map<string, Set<TextField>>();
  /** The revision the running transaction started at. */
  private began = 0;
  /** Prepared statements by SQL, so a write's handful of queries isn't compiled again on every call. */
  private stmts = new Map<string, unknown>();
  constructor(
    readonly db: Database,
    readonly limits: WriteLimits = {
      writes: WRITES_KEPT,
      resultBytes: RESULT_KEPT,
      totalBytes: RESULTS_KEPT_BYTES,
    },
  ) {}

  /** Records that the running transaction moved the revisions of `fields` of task `id`. */
  private moved(id: string, fields: readonly TextField[]): void {
    let s = this.texts.get(id);
    if (!s) this.texts.set(id, (s = new Set()));
    for (const f of fields) s.add(f);
  }

  private sql<P extends unknown[] = unknown[], R = unknown>(text: string): Stmt<P, R> {
    let s = this.stmts.get(text);
    if (!s) this.stmts.set(text, (s = this.db.prepare(text)));
    return s as Stmt<P, R>;
  }

  /** The row version a document had before the running transaction first wrote it (undo's `beforeRev`). */
  priorRev(table: Table, id: string): number {
    return this.prior.get(`${table}:${id}`) ?? this.rowRev(table, id);
  }

  private touch(table: Table, id: string): void {
    const k = `${table}:${id}`;
    if (!this.prior.has(k)) this.prior.set(k, this.rowRev(table, id));
  }

  /** The id when it names a document of `table`, else null; like Convex's normalizeId it doesn't check existence. */
  normalizeId(table: Table, id: string): string | null {
    return id.startsWith(PREFIX[table]) ? id : null;
  }

  get<T>(table: Table, id: string): (T & { _id: string; _creationTime: number }) | null {
    if (!this.normalizeId(table, id)) return null;
    const row = this.sql<[string, string], Row>(
      "SELECT id, doc, created_at FROM documents WHERE tbl = ? AND id = ?",
    ).get(table, id);
    return row ? this.read<T>(row) : null;
  }

  /** Every document in `table` with its versions, oldest first: what a snapshot sends. */
  allVersioned<T>(table: Table): (T & { _id: string; _creationTime: number } & Versioned)[] {
    return this.sql<[string], VersionedRow>(
      `SELECT id, doc, created_at, ${VERSION_COLUMNS} FROM documents WHERE tbl = ? ORDER BY created_at, id`,
    )
      .all(table)
      .map((row) => this.readVersioned<T>(table, row));
  }

  /** A document's row version: the revision that last wrote or deleted it, or 0 when it never existed. */
  rowRev(table: Table, id: string): number {
    const row =
      this.sql<[string, string], { rev: number }>(
        "SELECT rev FROM documents WHERE tbl = ? AND id = ?",
      ).get(table, id) ??
      this.sql<[string, string], { rev: number }>(
        "SELECT rev FROM tombstones WHERE tbl = ? AND id = ?",
      ).get(table, id);
    return row?.rev ?? 0;
  }

  /** A task's field revisions, or null when it doesn't exist. */
  fieldVersions(id: string): TextRevisions | null {
    const row = this.sql<[string], VersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM documents WHERE tbl = 'tasks' AND id = ?`,
    ).get(id);
    return row ? { title: row.title_rev ?? row.rev, notes: row.notes_rev ?? row.rev } : null;
  }

  /** Marks `field` of task `id` as saved by the running write: its revision rises even if its text stays the same. */
  saving(id: string, field: TextField): void {
    let s = this.saves.get(id);
    if (!s) this.saves.set(id, (s = new Set()));
    s.add(field);
  }

  /** The tasks the running transaction marked as saved (`saving`), with their fields. */
  saved(): ReadonlyMap<string, ReadonlySet<TextField>> {
    return this.saves;
  }

  /** Whether the running transaction has written `id` of `table` yet. */
  written(table: Table, id: string): boolean {
    return this.prior.has(`${table}:${id}`);
  }

  /**
   * The revisions the running transaction left for the text fields it wrote, by task: only those fields, so a reply
   * never pairs a field the client didn't write with a revision it hasn't read. Tasks it deleted have none.
   */
  textRevisions(): Record<string, WrittenRevisions> {
    const out: Record<string, WrittenRevisions> = {};
    for (const [id, fields] of this.texts) {
      const v = this.fieldVersions(id);
      if (!v) continue;
      const w: WrittenRevisions = {};
      for (const f of fields) w[f] = v[f];
      out[id] = w;
    }
    return out;
  }

  /**
   * What the first run of client write id `wid` answered: its stored result, or null when it ran but its result
   * wasn't kept (too large, dropped for room, or from before results were kept), or when the id is too old to tell
   * whether it ran (`expired`). Undefined when no write used `wid` and it's recent enough to know that.
   */
  replayOf(wid: string): { result: unknown } | null | undefined {
    const row = this.sql<[string], { result: string | null }>(
      "SELECT result FROM writes WHERE wid = ?",
    ).get(wid);
    if (!row)
      return STAMPED_BEFORE.test(wid) || this.expired(wid) || this.ahead(wid) ? null : undefined;
    return row.result === null ? null : { result: JSON.parse(row.result) as unknown };
  }

  /**
   * Whether `wid` may have run longer ago than ids are kept: it was made at a revision (`seenBy`) more than the window
   * behind, so a write it named may have been forgotten. An id that names no revision counts as made at revision 0.
   * Any write it named landed after that revision, so an id made within the window that isn't kept never ran.
   */
  expired(wid: string): boolean {
    return (seenBy(wid) ?? 0) < this.revision() - this.limits.writes;
  }

  /**
   * Whether `wid` names a read revision the store hasn't reached, as a page that read a store since restored from a
   * backup does: the window can't vouch for it, so its first use is refused like an expired one.
   */
  ahead(wid: string): boolean {
    const seen = seenBy(wid);
    return seen !== null && seen > this.revision();
  }

  /**
   * Records that client write id `wid` ran, with its result for replays when its UTF-8 encoding is small enough to
   * keep; then drops the oldest kept results while all of them take more than `limits.totalBytes`.
   */
  claimWrite(wid: string, result: unknown): void {
    const json = JSON.stringify(result);
    const bytes = utf8.encode(json).length;
    const keep = bytes <= this.limits.resultBytes;
    this.sql("INSERT INTO writes (wid, rev, result) VALUES (?, ?, ?)").run(
      wid,
      this.revision(),
      keep ? json : null,
    );
    if (!keep) return;
    let total = (this.counter("resultBytes") ?? 0) + bytes;
    const oldest = this.sql<[], { wid: string; bytes: number }>(
      "SELECT wid, LENGTH(CAST(result AS BLOB)) AS bytes FROM writes WHERE result IS NOT NULL ORDER BY rev LIMIT 32",
    );
    const drop = this.sql("UPDATE writes SET result = NULL WHERE wid = ?");
    while (total > this.limits.totalBytes) {
      const rows = oldest.all();
      if (!rows.length) break;
      for (const r of rows) {
        if (total <= this.limits.totalBytes) break;
        drop.run(r.wid);
        total -= r.bytes;
      }
    }
    this.setCounter("resultBytes", total);
  }

  /** Moves the revision on when the running transaction hasn't, so every write naming an id takes its own revision. */
  advance(): void {
    if (this.revision() === this.began) this.bump();
  }

  /** Whether any task names one of `projects` or `tags`: an indexed lookup that reads no task (task_refs). */
  anyTaskNames(projects: ReadonlySet<string>, tags: ReadonlySet<string>): boolean {
    const q = this.sql<[string, string], { x: number }>(
      "SELECT 1 AS x FROM task_refs WHERE kind = ? AND name = ? LIMIT 1",
    );
    for (const p of projects) if (q.get("project", p)) return true;
    for (const g of tags) if (q.get("tag", g)) return true;
    return false;
  }

  /**
   * Records which project and tags a task names (task_refs), or forgets them when it's gone (`fields` null). `was` is the
   * task before this write: when it named the same project and tags, nothing is rewritten.
   */
  private index(id: string, fields: object | null, was?: object | null): void {
    if (fields && was && sameRefs(fields, was)) return;
    this.sql("DELETE FROM task_refs WHERE task = ?").run(id);
    if (!fields) return;
    const { project, tags } = fields as { project?: unknown; tags?: unknown };
    const add = this.sql("INSERT OR IGNORE INTO task_refs (task, kind, name) VALUES (?, ?, ?)");
    if (typeof project === "string") add.run(id, "project", project);
    if (Array.isArray(tags)) for (const g of tags) if (typeof g === "string") add.run(id, "tag", g);
  }

  /** Every document in `table`, oldest first. */
  all<T>(table: Table): (T & { _id: string; _creationTime: number })[] {
    return this.sql<[string], Row>(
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
  insert<T extends object>(table: Table, given: T, id = Docs.newId(table)): string {
    const fields = table === "tasks" ? subtaskIdsIn(given) : given;
    const was = this.sql<[string], { created_at: number | null }>(
      "SELECT created_at FROM tombstones WHERE id = ?",
    ).get(id)?.created_at;
    // Creation times stay unique and rising, so "oldest first" is stable within one millisecond.
    const created = was ?? (this.last = Math.max(Date.now(), this.last + 1));
    this.touch(table, id);
    const rev = this.bump();
    const task = table === "tasks";
    this.sql(
      "INSERT INTO documents (id, tbl, doc, created_at, num, rev, title_rev, notes_rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      table,
      JSON.stringify(fields),
      created,
      numOf(fields),
      rev,
      task ? rev : null,
      task ? rev : null,
    );
    if (task) {
      this.moved(id, TEXT_FIELDS);
      this.index(id, fields);
    }
    this.sql("DELETE FROM tombstones WHERE id = ?").run(id);
    return id;
  }

  replace<T extends object>(table: Table, id: string, given: T): void {
    this.touch(table, id);
    const rev = this.bump();
    if (table === "tasks") {
      // A text field's revision moves when its text does, and when this write saves it explicitly (`saving`).
      const was = this.get<Record<string, unknown>>(table, id);
      const fields = subtaskIdsIn(given);
      const next = fields as Record<string, unknown>;
      const saved = this.saves.get(id);
      const [title, notes] = TEXT_FIELDS.map((f) => was?.[f] !== next[f] || !!saved?.has(f));
      if (title || notes)
        this.moved(
          id,
          TEXT_FIELDS.filter((_, i) => [title, notes][i]),
        );
      this.sql(
        `UPDATE documents SET doc = ?, num = ?, rev = ?,
           title_rev = CASE WHEN ? THEN ? ELSE title_rev END,
           notes_rev = CASE WHEN ? THEN ? ELSE notes_rev END
         WHERE tbl = ? AND id = ?`,
      ).run(JSON.stringify(fields), numOf(fields), rev, +title!, rev, +notes!, rev, table, id);
      this.index(id, fields, was);
      return;
    }
    this.sql("UPDATE documents SET doc = ?, num = ?, rev = ? WHERE tbl = ? AND id = ?").run(
      JSON.stringify(given),
      numOf(given),
      rev,
      table,
      id,
    );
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

  /**
   * Takes a document out of the store into the trash, whole, so `untrash` can put it back as it was. Answers its trash
   * row: a new one every time, never over an earlier copy. `tagIds`: the tags a trashed task names, by id.
   */
  trash(table: Table, id: string, tagIds?: string[]): number | null {
    const doc = this.docText(table, id);
    if (doc === undefined) return null;
    const from = this.rowRev(table, id);
    this.delete(table, id);
    return this.keep("trashed", table, id, doc, from, tagIds);
  }

  /** A document's stored JSON, or undefined when it doesn't exist. */
  docText(table: Table, id: string): string | undefined {
    return this.sql<[string, string], { doc: string }>(
      "SELECT doc FROM documents WHERE tbl = ? AND id = ?",
    ).get(table, id)?.doc;
  }

  /**
   * Keeps a copy (`doc`, a document's stored JSON) in trash_items under the running write (`writer`), with the row
   * version the document is at now and `from`, the one the write found. Answers its row.
   */
  keep(
    kind: "trashed" | "overwritten" | "reinserted",
    table: Table,
    id: string,
    doc: string,
    from: number,
    tagIds?: string[],
  ): number {
    return this.sql<unknown[], { seq: number }>(
      "INSERT INTO trash_items (id, tbl, doc, tag_ids, trashed_at, kind, wid, rev, from_rev) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING seq",
    ).get(
      id,
      table,
      doc,
      tagIds ? JSON.stringify(tagIds) : null,
      Date.now(),
      kind,
      this.writer,
      this.rowRev(table, id),
      from,
    )!.seq;
  }

  /**
   * Gives every subtask stored before subtask ids one (BBP-291), once per store: in each task, and in each copy of a
   * task kept for Recently removed, Restore and Redo (trash_items). A task's subtasks get new ids. Its copies, newest
   * first, take the ids its newer versions (the task, then each newer copy) gave the same subtasks (idsFromVersions), so
   * Undo and Redo across the upgrade keep each subtask's id. Each task it changes is written as any write is, so pages
   * read the ids (`since`); the copies that expected its row version take the new one (movedCopies). Copies are read a
   * page at a time, and only those with subtasks. Call it inside Docs.transaction.
   */
  giveSubtaskIds(): number {
    if (this.counter("subtaskIds") !== null) return 0;
    // A store not yet migrated past migration 12 (a test of an older one) waits until it is.
    if (
      !this.sql("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trash_items'").get()
    )
      return 0;
    const lacks = (list: unknown): list is ChecklistItem[] =>
      Array.isArray(list) && list.some((x: ChecklistItem) => !x?.id);
    /** Each task's versions seen so far, newest first, their subtasks with ids. */
    const versions = new Map<string, ChecklistItem[]>();
    const seen = (id: string, list: ChecklistItem[]) =>
      versions.set(id, [...(versions.get(id) ?? []), ...list]);
    let n = 0;
    for (const t of this.all<{ checklist?: unknown }>("tasks")) {
      const { _id: id, _creationTime, ...fields } = t;
      void _creationTime;
      if (!lacks(fields.checklist)) {
        if (Array.isArray(fields.checklist)) seen(id, fields.checklist as ChecklistItem[]);
        continue;
      }
      const from = this.rowRev("tasks", id);
      this.replace("tasks", id, fields);
      this.movedCopies("tasks", id, from, this.rowRev("tasks", id));
      seen(id, this.get<{ checklist: ChecklistItem[] }>("tasks", id)?.checklist ?? []);
      n++;
    }
    n += this.giveCopiesIds(versions, seen);
    this.setCounter("subtaskIds", 1);
    return n;
  }

  /**
   * The subtask-id migration's second part (giveSubtaskIds): each kept copy of a task with subtasks, newest first and a
   * page at a time, takes the ids its task's newer versions (`versions`) gave the same subtasks. Answers how many it
   * changed.
   */
  private giveCopiesIds(
    versions: Map<string, ChecklistItem[]>,
    seen: (id: string, list: ChecklistItem[]) => void,
  ): number {
    const page = this.sql<[number], { seq: number; id: string; doc: string }>(
      `SELECT seq, id, doc FROM trash_items
       WHERE tbl = 'tasks' AND seq < ? AND json_array_length(doc, '$.checklist') > 0
       ORDER BY seq DESC LIMIT ${COPY_PAGE}`,
    );
    const write = this.sql<[string, number], unknown>(
      "UPDATE trash_items SET doc = ? WHERE seq = ?",
    );
    let n = 0;
    for (let copies = page.all(Number.MAX_SAFE_INTEGER); copies.length;) {
      for (const c of copies) {
        const doc = JSON.parse(c.doc) as { checklist: ChecklistItem[] };
        if (doc.checklist.every((x) => x?.id)) {
          seen(c.id, doc.checklist);
          continue;
        }
        const list = idsFromVersions(doc.checklist, versions.get(c.id) ?? []);
        write.run(JSON.stringify({ ...doc, checklist: list }), c.seq);
        seen(c.id, list);
        n++;
      }
      copies = page.all(copies.at(-1)!.seq);
    }
    return n;
  }

  /** The copies of `id` kept under no write, as stored JSON: what refused Undos would have put back (keepStaleUndo). */
  unownedCopies(table: Table, id: string): string[] {
    return this.sql<[Table, string], { doc: string }>(
      "SELECT doc FROM trash_items WHERE tbl = ? AND id = ? AND kind = 'overwritten' AND wid IS NULL",
    )
      .all(table, id)
      .map((r) => r.doc);
  }

  /** The copies write `wid` kept (an undo's: what Redo puts back), oldest first. */
  keptBy(wid: string): KeptCopy[] {
    return this.sql<[string], KeptRow>(
      "SELECT seq, id, tbl, doc, tag_ids, kind, rev, from_rev FROM trash_items WHERE wid = ? ORDER BY seq",
    )
      .all(wid)
      .map(kept);
  }

  /** One kept copy by its row, whatever its kind; null when it's gone. */
  copy(seq: number): KeptCopy | null {
    const row = this.sql<[number], KeptRow>(
      "SELECT seq, id, tbl, doc, tag_ids, kind, rev, from_rev FROM trash_items WHERE seq = ?",
    ).get(seq);
    return row ? kept(row) : null;
  }

  /**
   * A write moved `table`/`id` from row version `from` to `to` without changing what it holds (a save of the same text,
   * a redo putting back what an undo found): the copies that expected `from` take `to`, as the page's steps do.
   */
  movedCopies(table: Table, id: string, from: number, to: number): void {
    this.sql(
      "UPDATE trash_items SET rev = ? WHERE tbl = ? AND id = ? AND rev = ? AND kind != 'trashed'",
    ).run(to, table, id, from);
  }

  /** A trashed copy of `id`: the row `seq` names, or without one the copy from before migration 10, else the latest; null when there's none. */
  trashed<T>(
    id: string,
    seq?: number,
  ): { seq: number; table: Table; fields: T; tagIds: string[] | null } | null {
    const row = this.sql<
      unknown[],
      { seq: number; tbl: Table; doc: string; tag_ids: string | null }
    >(
      seq === undefined
        ? // A Restore from before migration 10 names only the id: it means the copy trashed then (`legacy`).
          "SELECT seq, tbl, doc, tag_ids FROM trash_items WHERE id = ? AND kind = 'trashed' ORDER BY legacy DESC, seq DESC LIMIT 1"
        : "SELECT seq, tbl, doc, tag_ids FROM trash_items WHERE id = ? AND seq = ?",
    ).get(...(seq === undefined ? [id] : [id, seq]));
    return row
      ? {
          seq: row.seq,
          table: row.tbl,
          fields: JSON.parse(row.doc) as T,
          tagIds: row.tag_ids === null ? null : (JSON.parse(row.tag_ids) as string[]),
        }
      : null;
  }

  /** The trashed copy of `table`/`id` the write that left row version `rev` made, or null. */
  trashedAt(table: Table, id: string, rev: number): number | null {
    return (
      this.sql<[string, string, number], { seq: number }>(
        "SELECT seq FROM trash_items WHERE tbl = ? AND id = ? AND rev = ? AND kind = 'trashed' ORDER BY seq DESC LIMIT 1",
      ).get(table, id, rev)?.seq ?? null
    );
  }

  /** Whether any copy of `id` is in the trash. */
  inTrash(id: string): boolean {
    return !!this.sql<[string], { one: number }>(
      "SELECT 1 AS one FROM trash_items WHERE id = ? AND kind = 'trashed' LIMIT 1",
    ).get(id);
  }

  /** Forgets one trashed copy: it was put back. */
  untrashed(seq: number): void {
    this.sql("DELETE FROM trash_items WHERE seq = ?").run(seq);
  }

  /** The latest `limit` trashed copies, newest first, with what names each (a task's number and title, or a name). */
  recentTrash(limit: number): TrashRow[] {
    return this.searchTrash({ limit }).items;
  }

  /**
   * Trashed copies, newest first, a page at a time: those older than `before` (a `seq`) whose label holds every word of
   * `q`. A task's label is its number and title (WS-12 Title); a word that is a number, with or without the prefix,
   * also finds the task with that number. `more` says whether an older page is left.
   */
  searchTrash(opts: { q?: string; before?: number; limit: number }): {
    items: TrashRow[];
    more: boolean;
  } {
    const words = (opts.q ?? "").toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
    const label =
      "lower(CASE WHEN tbl = 'tasks' THEN ? || '-' || json_extract(doc, '$.num') || ' ' ELSE '' END || COALESCE(json_extract(doc, '$.title'), json_extract(doc, '$.name'), ''))";
    // A copy re-created by an undo is the live document; Redo alone takes it out again.
    const where: string[] = ["kind != 'reinserted'"];
    const args: unknown[] = [];
    if (opts.before !== undefined) {
      where.push("seq < ?");
      args.push(opts.before);
    }
    const prefix = TASK_PREFIX.toLowerCase();
    for (const w of words) {
      const num = new RegExp(`^(?:${prefix}-)?(\\d{1,9})$`).exec(w);
      if (num && w.startsWith(`${prefix}-`)) {
        where.push("tbl = 'tasks' AND json_extract(doc, '$.num') = ?");
        args.push(Number(num[1]));
      } else if (num) {
        where.push(`(json_extract(doc, '$.num') = ? OR instr(${label}, ?) > 0)`);
        args.push(Number(num[1]), TASK_PREFIX, w);
      } else {
        where.push(`instr(${label}, ?) > 0`);
        args.push(TASK_PREFIX, w);
      }
    }
    const rows = this.sql<
      unknown[],
      {
        seq: number;
        id: string;
        tbl: Table;
        name: string | null;
        num: number | null;
        trashed_at: number;
        kind: CopyKind;
      }
    >(
      `SELECT seq, id, tbl, kind, COALESCE(json_extract(doc, '$.title'), json_extract(doc, '$.name')) AS name, json_extract(doc, '$.num') AS num, trashed_at FROM trash_items WHERE ${where.join(" AND ")} ORDER BY seq DESC LIMIT ?`,
    ).all(...args, opts.limit + 1);
    return {
      items: rows.slice(0, opts.limit).map((r) => ({
        seq: r.seq,
        id: r.id,
        table: r.tbl,
        name: String(r.name ?? ""),
        num: typeof r.num === "number" ? r.num : null,
        trashedAt: r.trashed_at,
        kind: r.kind === "overwritten" ? ("replaced" as const) : ("removed" as const),
      })),
      more: rows.length > opts.limit,
    };
  }

  delete(table: Table, id: string): void {
    this.touch(table, id);
    const rev = this.bump();
    const created = this.sql<[string, string], { created_at: number }>(
      "SELECT created_at FROM documents WHERE tbl = ? AND id = ?",
    ).get(table, id)?.created_at;
    this.sql("DELETE FROM documents WHERE tbl = ? AND id = ?").run(table, id);
    if (table === "tasks") this.index(id, null);
    this.sql(
      "INSERT INTO tombstones (id, tbl, rev, created_at, wid) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET rev = excluded.rev, created_at = excluded.created_at, wid = excluded.wid",
    ).run(id, table, rev, created ?? null, this.writer);
  }

  counter(name: string): number | null {
    return (
      this.sql<[string], { value: number }>("SELECT value FROM counters WHERE name = ?").get(name)
        ?.value ?? null
    );
  }

  setCounter(name: string, value: number): void {
    this.sql(
      "INSERT INTO counters (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
    ).run(name, value);
  }

  /** The highest task number stored. */
  topNum(): number {
    return (
      this.sql<[], { n: number | null }>(
        "SELECT MAX(num) AS n FROM documents WHERE tbl = 'tasks'",
      ).get()?.n ?? 0
    );
  }

  /** How many writes the store has seen; a snapshot carries it so clients can order snapshots. */
  revision(): number {
    return this.counter("revision") ?? 0;
  }

  /**
   * Runs `fn` as one SQLite transaction: everything it writes lands, or nothing does. Ends by forgetting write ids (and
   * their results) more than WRITES_KEPT revisions older than the revision the transaction leaves, an indexed delete of
   * the few that just fell out of the window.
   */
  transaction<R>(fn: () => R): R {
    this.reset();
    try {
      return this.db.transaction(() => {
        this.began = this.revision();
        const r = fn();
        this.forget(this.revision() - this.limits.writes);
        return r;
      })();
    } finally {
      this.reset();
    }
  }

  /** Forgets write ids, and their results, left before revision `rev`: an indexed delete of the few that fell out. */
  private forget(rev: number): void {
    const freed = this.sql<[number], { bytes: number }>(
      "SELECT COALESCE(SUM(LENGTH(CAST(result AS BLOB))), 0) AS bytes FROM writes WHERE rev < ? AND result IS NOT NULL",
    ).get(rev)!.bytes;
    this.sql("DELETE FROM writes WHERE rev < ?").run(rev);
    if (freed) this.setCounter("resultBytes", (this.counter("resultBytes") ?? 0) - freed);
  }

  private reset(): void {
    this.prior.clear();
    this.saves.clear();
    this.texts.clear();
  }

  /** The documents of `table` written after revision `since`, with their versions, oldest first. */
  since<T>(
    table: Table,
    since: number,
  ): (T & { _id: string; _creationTime: number } & Versioned)[] {
    return this.sql<[string, number], VersionedRow>(
      `SELECT id, doc, created_at, ${VERSION_COLUMNS} FROM documents WHERE tbl = ? AND rev > ? ORDER BY created_at, id`,
    )
      .all(table, since)
      .map((row) => this.readVersioned<T>(table, row));
  }

  /** The ids deleted after revision `since`, by table, each with the client write that deleted it when it named one. */
  deletedSince(since: number): { id: string; table: Table; wid?: string }[] {
    return this.sql<[number], { id: string; tbl: Table; wid: string | null }>(
      "SELECT id, tbl, wid FROM tombstones WHERE rev > ?",
    )
      .all(since)
      .map((r) => {
        const out: { id: string; table: Table; wid?: string } = { id: r.id, table: r.tbl };
        if (r.wid) out.wid = r.wid;
        return out;
      });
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

  private readVersioned<T>(
    table: Table,
    row: VersionedRow,
  ): T & { _id: string; _creationTime: number } & Versioned {
    const out = { ...this.read<T>(row), _rev: row.rev } as T & {
      _id: string;
      _creationTime: number;
    } & Versioned;
    if (table === "tasks") Object.assign(out, versionsOf(row));
    return out;
  }
}

/**
 * A task row's field revisions as the client compares them (`r<rev>`). A row no write has versioned yet goes by its row
 * revision, as the migration does.
 */
function versionsOf(row: VersionRow): Pick<Versioned, "_v"> {
  return { _v: { title: `r${row.title_rev ?? row.rev}`, notes: `r${row.notes_rev ?? row.rev}` } };
}

/** Whether two task documents name the same project and the same tags. */
function sameRefs(a: object, b: object): boolean {
  const x = a as { project?: unknown; tags?: unknown },
    y = b as { project?: unknown; tags?: unknown };
  if (x.project !== y.project) return false;
  const xt = Array.isArray(x.tags) ? x.tags : [],
    yt = Array.isArray(y.tags) ? y.tags : [];
  return xt.length === yt.length && xt.every((g, i) => g === yt[i]);
}

const numOf = (fields: object): number | null => {
  const num = (fields as { num?: unknown }).num;
  return typeof num === "number" ? num : null;
};
