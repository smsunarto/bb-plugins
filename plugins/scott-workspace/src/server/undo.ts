// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/undo.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Puts documents back the way an action found them, all or nothing. yoji replaced each document with what the action
// found, over whatever had changed since. Here an undo runs only while every document it touches is still at the row
// version the action left it at (Docs.rowRev, never reused, so a change that was later set back still counts), and it
// writes each one back exactly as the action found it, so undoing twice in a row walks back two
// actions. Anything changed since, in this window or another, refuses the whole undo and writes nothing; so does a
// restore that would leave the store in a state a normal write couldn't make (a duplicate tag name, a task naming a
// project or tag that's gone). Task numbers are never given back: undoing a create doesn't free its number.
import { REDO_CHANGED } from "../shared/sync";
import type { ChecklistItem, TagFields, TaskFields } from "../shared/types";
import { idsFromVersions, type CopyKind, type Docs, type KeptCopy, type Table } from "./docs";
import * as tags from "./tags";
import { STALE_PAGE, WorkspaceError } from "./lib";
import type { UndoBefore, UndoEntry } from "./validators";

/** The refusal an undo gets when something it would put back changed after the action. */
export const CHANGED_SINCE = "Can't undo: changed since";

type Fields = Record<string, unknown>;

/** A document's fields without its id and creation time, or null when it doesn't exist. */
function fieldsOf(docs: Docs, table: Table, id: string): Fields | null {
  const doc = docs.get<Fields>(table, id);
  if (!doc) return null;
  const { _id, _creationTime, ...fields } = doc;
  void _id;
  void _creationTime;
  return fields;
}

/**
 * Completes a write's undo entries: one per document (the first `before` it recorded), each with the row versions the
 * write found it at and left it at. Call it inside the write's transaction, after the write.
 */
export function finishUndo(docs: Docs, entries: UndoBefore[]): UndoEntry[] {
  const seen = new Set<string>();
  const out: UndoEntry[] = [];
  for (const e of entries) {
    const key = `${e.table}:${e.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...e,
      beforeRev: docs.priorRev(e.table, e.id),
      afterRev: docs.rowRev(e.table, e.id),
    } as UndoEntry);
  }
  return out;
}

export { REDO_CHANGED };

/**
 * Undoes one action, or refuses it with a WorkspaceError and writes nothing. Answers each entry's new row version: the
 * document now holds what it held at `beforeRev`, so the page lets an earlier action's undo accept it in that one's
 * place (rebaseUndo in shared/sync.ts), and undoing twice walks back two actions. Every document it changes keeps a
 * copy of what it held in the trash table, under the undo's write id (Docs.keep), in this transaction: one it writes
 * over (`overwritten`), one it takes out (`trashed`) and one it puts back (`reinserted`). Redo (`redoUndo`) restores
 * from those copies, so it needs nothing the page held, and Recently removed lists the overwritten ones. A document an
 * earlier Redo moved to the trash comes back from there, its copy with it. Call it inside Docs.transaction.
 */
export function restoreEntries(
  docs: Docs,
  entries: UndoEntry[],
): { revs: number[]; trashed: Trashed[] } {
  for (const e of entries)
    if (docs.rowRev(e.table, e.id) !== e.afterRev) throw new WorkspaceError(CHANGED_SINCE);
  // Each document as the action left it, which the version check just proved it still is.
  const after = entries.map((e) => fieldsOf(docs, e.table, e.id));
  const tagIds = tagIdsOf(
    docs,
    entries.map((e, i) => (e.table === "tasks" ? after[i] : null)),
  );
  const trashed: Trashed[] = [];
  entries.forEach((e, i) => {
    const text = docs.docText(e.table, e.id);
    const from = docs.rowRev(e.table, e.id);
    // Undoing a create never deletes: the document goes to the trash, whole, for `untrash`.
    if (e.before === null) {
      const seq = text !== undefined ? docs.trash(e.table, e.id, tagIds[i]) : null;
      if (seq !== null) trashed.push({ table: e.table, id: e.id, seq });
    } else if (text !== undefined) {
      docs.replace(e.table, e.id, e.before);
      docs.keep("overwritten", e.table, e.id, text, from, tagIds[i]);
    } else {
      // A Redo moved it to the trash (its copy's row version is the one the Redo left): that copy comes back too.
      const left = docs.trashedAt(e.table, e.id, e.afterRev);
      if (left !== null) docs.untrashed(left);
      docs.insert(e.table, e.before, e.id);
      docs.keep("reinserted", e.table, e.id, JSON.stringify(e.before), from);
    }
  });
  checkRestored(docs, entries, after);
  return { revs: entries.map((e) => docs.rowRev(e.table, e.id)), trashed };
}

/** The refusal an Undo from a page opened before subtask ids gets (staleUndo), saying where its text went. */
export const STALE_UNDO = `${STALE_PAGE}. What this Undo would have put back is in Recently removed.`;

const lacksIds = (fields: Fields | null): boolean => {
  const list = (fields as { checklist?: unknown } | null)?.checklist;
  return Array.isArray(list) && list.some((x: ChecklistItem | null) => !x?.id);
};

/**
 * The entries of an Undo a page made before subtask ids that can't run: a task the subtask-id migration (or anything
 * since) wrote after the action. Such an entry's copy names subtasks without ids, so it can't be put back without
 * guessing which subtask is which.
 */
export function staleUndo(docs: Docs, entries: UndoEntry[]): UndoEntry[] {
  return entries.filter(
    (e) => e.table === "tasks" && docs.rowRev(e.table, e.id) !== e.afterRev && lacksIds(e.before),
  );
}

/**
 * Keeps what stale Undo entries (staleUndo) would have put back, so the text a page opened before subtask ids held in
 * its Undo isn't lost: each as a replaced copy in Recently removed, under no write (Redo never takes it), its subtasks
 * with the ids the task gives the same ones now (idsFromVersions). Pressing Undo again keeps nothing more.
 */
export function keepStaleUndo(docs: Docs, entries: UndoEntry[]): void {
  const plainList = (doc: Fields) =>
    JSON.stringify({
      ...doc,
      checklist: ((doc as { checklist?: ChecklistItem[] }).checklist ?? []).map((x) => ({
        ...x,
        id: undefined,
      })),
    });
  for (const e of entries) {
    const before = e.before as Fields;
    if (
      docs.unownedCopies("tasks", e.id).some((d) => plainList(JSON.parse(d)) === plainList(before))
    )
      continue;
    const now = docs.get<TaskFields>("tasks", e.id);
    const list = idsFromVersions((before as unknown as TaskFields).checklist, now?.checklist ?? []);
    docs.keep(
      "overwritten",
      "tasks",
      e.id,
      JSON.stringify({ ...before, checklist: list }),
      docs.rowRev("tasks", e.id),
      tagIdsOf(docs, [before])[0],
    );
  }
}

/**
 * The tags each task names, by id, read before anything moves (a tag the same write trashes included), so a copy
 * links them by id however they're renamed later. `undefined` for anything not a task; the tags table is read once,
 * and only for a task that names a tag.
 */
function tagIdsOf(docs: Docs, tasks: (Fields | null)[]): (string[] | undefined)[] {
  let byName: Map<string, string> | undefined;
  return tasks.map((was) => {
    if (!was) return undefined;
    const named = (was as unknown as TaskFields).tags;
    if (!named.length) return [];
    byName ??= new Map(docs.all<TagFields>("tags").map((g) => [g.name, g._id]));
    return named.flatMap((n) => byName!.get(n) ?? []);
  });
}

/**
 * What `redoUndo` applies first: projects, then tags, then tasks, so a task's tags are named as the Redo leaves them;
 * within each, what the undo wrote over or put back before what it trashed.
 */
const REDO_ORDER = (c: KeptCopy) => PARENTS_FIRST[c.table] * 2 + (c.kind === "trashed" ? 1 : 0);

/**
 * Redoes undo `of` from the copies it kept (restoreEntries), or refuses with a WorkspaceError and writes nothing, the
 * copies kept: "Nothing to redo" when it kept none (it never ran, a Redo used them, or Recently removed restored them),
 * REDO_CHANGED when a document it wrote over or put back changed since. A document it wrote over gets its copy back,
 * keeping what it held as a copy in turn; one it put back goes to the trash; one it trashed comes back. Answers undo
 * entries, so the Redo is a step Undo takes back. Call it inside Docs.transaction.
 */
export function redoUndo(docs: Docs, of: string): { undo: UndoBefore[] } {
  const copies = docs.keptBy(of).sort((a, b) => REDO_ORDER(a) - REDO_ORDER(b));
  if (!copies.length) throw new WorkspaceError("Nothing to redo");
  const changed = copies.some((c) => c.kind !== "trashed" && docs.rowRev(c.table, c.id) !== c.rev);
  if (changed) throw new WorkspaceError(REDO_CHANGED);
  // Each document as it is now, which the Redo writes over, and the tags a task names by id, read before anything moves.
  const after = copies.map((c) => fieldsOf(docs, c.table, c.id));
  const tagIds = tagIdsOf(
    docs,
    copies.map((c, i) => (c.table === "tasks" && c.kind !== "trashed" ? after[i] : null)),
  );
  const tagsNow = tagReader(docs);
  // Read when the first task comes back, after every tag copy: a task links its tags by id, as each is named then.
  const taskTags = tagReader(docs);
  copies.forEach((c, i) => {
    if (c.kind === "trashed") {
      putBack(docs, c, c.table === "tasks" ? taskTags : tagsNow, true);
      // Back as it was at `fromRev`: a copy an earlier undo kept of it then (an edit's) expects it now.
      if (c.fromRev !== null)
        docs.movedCopies(c.table, c.id, c.fromRev, docs.rowRev(c.table, c.id));
      return;
    }
    docs.untrashed(c.seq);
    if (c.kind === "reinserted") return void docs.trash(c.table, c.id, tagIds[i]);
    const text = docs.docText(c.table, c.id)!;
    const from = docs.rowRev(c.table, c.id);
    docs.replace(
      c.table,
      c.id,
      c.table === "tasks" ? { ...c.fields, tags: linkedTags(c, taskTags) } : c.fields,
    );
    docs.keep("overwritten", c.table, c.id, text, from, tagIds[i]);
    // The document holds again what it held at `fromRev`: a copy kept then (an earlier undo's) expects it now.
    if (c.fromRev !== null) docs.movedCopies(c.table, c.id, c.fromRev, docs.rowRev(c.table, c.id));
  });
  // As undo entries: a document the Redo takes out was put back (`before` null), the rest get their copy back.
  const entries = copies.map(
    (c) =>
      ({
        table: c.table,
        id: c.id,
        before: c.kind === "reinserted" ? null : c.fields,
      }) as UndoEntry,
  );
  checkRestored(docs, entries, after);
  return {
    undo: copies.map((c, i) => ({ table: c.table, id: c.id, before: after[i] }) as UndoBefore),
  };
}

/** The tags as they're named now, by id: read once, and only when something asks. */
function tagReader(docs: Docs): () => Map<string, string> {
  let tags: Map<string, string> | undefined;
  return () => (tags ??= new Map(docs.all<TagFields>("tags").map((g) => [g._id, g.name])));
}

type Copy = { seq: number; table: Table; id: string; fields: Fields; tagIds: string[] | null };

/**
 * Puts one trashed copy back under its id: a tag unless its name is taken, a task with its tags linked by id as each
 * is named now and without a project that's gone. Refuses (WorkspaceError) when a document holds the id now.
 */
function putBack(docs: Docs, t: Copy, tagsNow: () => Map<string, string>, redoing = false): void {
  if (docs.get(t.table, t.id))
    throw new WorkspaceError(
      "Can't restore: something else has this item's id now, so it stays in the trash",
    );
  let fields = t.fields;
  if (t.table === "tags") {
    const name = String(fields.name);
    if ([...tagsNow().values()].includes(name))
      throw new WorkspaceError(`Can't restore: a tag named "${name}" exists now`);
    tagsNow().set(t.id, name);
  }
  if (t.table === "tasks")
    fields = redoing
      ? { ...sanitized(docs, t, tagsNow), tags: linkedTags(t, tagsNow) }
      : sanitized(docs, t, tagsNow);
  docs.untrashed(t.seq);
  docs.insert(t.table, fields, t.id);
}

/**
 * The tags a task copy names, by the ids it kept, as each is named now: what Redo links. Never by name, so a tag renamed
 * since stays linked and one that took an old name never is. Refuses (REDO_CHANGED, the copy kept) when a tag it names
 * is gone or its ids weren't kept.
 */
function linkedTags(t: Copy, tagsNow: () => Map<string, string>): string[] {
  const named = (t.fields as unknown as TaskFields).tags;
  if (!named.length) return [];
  if (!t.tagIds || t.tagIds.length !== named.length) throw new WorkspaceError(REDO_CHANGED);
  return t.tagIds.map((g) => {
    const name = tagsNow().get(g);
    if (name === undefined) throw new WorkspaceError(REDO_CHANGED);
    return name;
  });
}

/** A task copy's fields without a project that's gone, its tags linked by id as each is named now (by name before migration 10). */
function sanitized(docs: Docs, t: Copy, tagsNow: () => Map<string, string>): Fields {
  const task = t.fields as unknown as TaskFields;
  const project =
    task.project !== undefined && docs.get("projects", task.project) ? task.project : undefined;
  const named = !task.tags.length
    ? []
    : t.tagIds
      ? t.tagIds.flatMap((g) => tagsNow().get(g) ?? [])
      : task.tags.filter((n) => [...tagsNow().values()].includes(n));
  const fields: Fields = { ...t.fields, tags: named };
  if (project === undefined) delete fields.project;
  return fields;
}

/** A document an undo moved to the trash: `seq` names its copy (Docs.trash); without it, the latest copy of `id`. */
export interface Trashed {
  table: Table;
  id: string;
  seq?: number;
}

/** What `untrash` puts back first: a project or tag before the tasks that name it, whatever order they're given in. */
const PARENTS_FIRST: Record<Table, number> = { projects: 0, tags: 1, tasks: 2 };

/**
 * Puts trashed documents back as they were, at their old place in every list, projects and tags before tasks. A task
 * keeps every field but a project or tag that's gone since, as deleting one does; its tags are linked by id, as each is
 * named now. A copy already put back is skipped. Refuses the whole restore, keeping every copy in the trash, when a
 * document holds its id now or another tag has taken a tag's name. Answers undo entries that move them to the trash
 * again. Call it inside Docs.transaction.
 */
export function untrash(docs: Docs, items: Trashed[]): { undo: UndoBefore[] } {
  const seen = new Set<number>();
  const copies = items
    .flatMap(({ table, id, seq }) => {
      const t = seq === undefined ? docs.trashed<Fields>(id) : docs.copy(seq);
      // A copy is put back only under the id and table it was kept for, and never one a Redo alone takes out.
      if (!t || seen.has(t.seq) || t.table !== table) return [];
      const kept = seq === undefined ? null : (t as KeptCopy);
      if (kept && (kept.id !== id || kept.kind === "reinserted")) return [];
      seen.add(t.seq);
      return [{ kind: "trashed" as CopyKind, ...t, id }];
    })
    .sort((a, b) => PARENTS_FIRST[a.table] - PARENTS_FIRST[b.table]);
  // The tags table is read once, and only when a tag or a tagged task comes back.
  const tagsNow = tagReader(docs);
  const undo: UndoBefore[] = [];
  for (const t of copies) {
    if (t.kind === "overwritten" && docs.get(t.table, t.id)) {
      putOver(docs, t, tagsNow, undo);
      continue;
    }
    putBack(docs, t, tagsNow);
    undo.push({ table: t.table, id: t.id, before: null } as UndoBefore);
  }
  return { undo };
}

/**
 * Puts a version an undo or Redo wrote over back over the document holding its id now, keeping that one as a copy in
 * turn: a task without a project or tag that's gone (its tags linked by id), a tag renamed on every task that names it,
 * unless another tag has the name. Pushes undo entries for each document it writes.
 */
function putOver(
  docs: Docs,
  t: Copy,
  tagsNow: () => Map<string, string>,
  undo: UndoBefore[],
): void {
  const now = fieldsOf(docs, t.table, t.id)!;
  const text = docs.docText(t.table, t.id)!;
  const from = docs.rowRev(t.table, t.id);
  const ids = tagIdsOf(docs, [t.table === "tasks" ? now : null])[0];
  docs.untrashed(t.seq);
  if (t.table === "tags") {
    const tag = t.fields as unknown as TagFields;
    tags.update(docs, { id: t.id, name: tag.name, color: tag.color, order: tag.order }, undo);
    tagsNow().set(t.id, tag.name);
  } else {
    docs.replace(t.table, t.id, t.table === "tasks" ? sanitized(docs, t, tagsNow) : t.fields);
    undo.push({ table: t.table, id: t.id, before: now } as UndoBefore);
  }
  docs.keep("overwritten", t.table, t.id, text, from, ids);
}

/**
 * Throws (so the transaction writes nothing) when the restore left what no normal write could: two tags with one name,
 * a project or tag name the restore took away that a task still names, or a restored task naming one that's gone.
 * Reads only what the restore could have broken: the tags table (small) when it touched a tag or a task's tags, the
 * restored tasks by id, and, when it removed or renamed a project or tag, an indexed lookup that reads no
 * task (Docs.anyTaskNames). `after` is each entry's document as the action left it.
 */
function checkRestored(docs: Docs, entries: UndoEntry[], after: (Fields | null)[]): void {
  const touched = (table: UndoEntry["table"]) => entries.some((e) => e.table === table);
  const restoredTasks = entries.flatMap((e) =>
    e.table === "tasks" && e.before ? [docs.get<TaskFields>("tasks", e.id)!] : [],
  );
  const needTags = touched("tags") || restoredTasks.some((t) => t.tags.length > 0);
  const tags = needTags ? docs.all<TagFields>("tags") : [];
  const names = new Set(tags.map((g) => g.name));
  if (names.size !== tags.length) throw new WorkspaceError(CHANGED_SINCE);
  const goneProjects = new Set<string>(),
    goneTags = new Set<string>();
  entries.forEach((e, i) => {
    const was = after[i];
    if (e.table === "projects" && was && !docs.get("projects", e.id)) goneProjects.add(e.id);
    if (e.table === "tags" && was && !names.has(was.name as string))
      goneTags.add(was.name as string);
  });
  for (const t of restoredTasks) {
    if (t.project !== undefined && !docs.get("projects", t.project))
      throw new WorkspaceError(CHANGED_SINCE);
    if (t.tags.some((g) => !names.has(g))) throw new WorkspaceError(CHANGED_SINCE);
  }
  if (!goneProjects.size && !goneTags.size) return;
  if (docs.anyTaskNames(goneProjects, goneTags)) throw new WorkspaceError(CHANGED_SINCE);
}
