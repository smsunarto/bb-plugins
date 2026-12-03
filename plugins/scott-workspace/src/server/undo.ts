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
import type { TagFields, TaskFields } from "../shared/types";
import type { Docs, Table } from "./docs";
import { WorkspaceError } from "./lib";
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

/**
 * Undoes one action, or refuses it with a WorkspaceError and writes nothing. Answers each entry's new row version: the
 * document now holds what it held at `beforeRev`, so the page lets an earlier action's undo accept it in that one's
 * place (rebaseUndo in shared/sync.ts), and undoing twice walks back two actions. Also answers what it wrote over
 * (`undo`, each document as the action left it), which restored in turn is Redo. A document an earlier undo moved to
 * the trash comes back from there, its copy with it, as Restore brings it. Call it inside Docs.transaction.
 */
export function restoreEntries(
  docs: Docs,
  entries: UndoEntry[],
): { revs: number[]; trashed: Trashed[]; undo: UndoBefore[] } {
  for (const e of entries)
    if (docs.rowRev(e.table, e.id) !== e.afterRev) throw new WorkspaceError(CHANGED_SINCE);
  // Each document as the action left it, which the version check just proved it still is.
  const after = entries.map((e) => fieldsOf(docs, e.table, e.id));
  // The tags each task going to the trash names, by id, read before anything moves (a tag this undo trashes too
  // included), so Restore links them by id. The tags table is read once, and only for a task that names a tag.
  let byName: Map<string, string> | undefined;
  const tagIds = after.map((was, i) => {
    if (entries[i]!.table !== "tasks" || entries[i]!.before !== null || !was) return undefined;
    const named = (was as unknown as TaskFields).tags;
    if (!named.length) return [];
    byName ??= new Map(docs.all<TagFields>("tags").map((g) => [g.name, g._id]));
    return named.flatMap((n) => byName!.get(n) ?? []);
  });
  const trashed: Trashed[] = [];
  const tagsNow = tagReader(docs);
  entries.forEach((e, i) => {
    const exists = docs.get(e.table, e.id) !== null;
    // Undoing a create never deletes: the document goes to the trash, whole, for `untrash`.
    if (e.before === null) {
      const seq = exists ? docs.trash(e.table, e.id, tagIds[i]) : null;
      if (seq !== null) trashed.push({ table: e.table, id: e.id, seq });
    } else if (exists) docs.replace(e.table, e.id, e.before);
    else {
      // Redoing a create an undo trashed: its copy there is what comes back, so none is left behind.
      const copy = docs.trashed<Fields>(e.id);
      if (copy && copy.table === e.table && sameFields(copy.fields, e.before))
        putBack(docs, { ...copy, id: e.id }, tagsNow);
      else docs.insert(e.table, e.before, e.id);
    }
  });
  checkRestored(docs, entries, after);
  return {
    revs: entries.map((e) => docs.rowRev(e.table, e.id)),
    trashed,
    undo: entries.map((e, i) => ({ table: e.table, id: e.id, before: after[i] }) as UndoBefore),
  };
}

/** Whether two documents' fields are the same, whatever order their keys are in. */
function sameFields(a: Fields, b: Fields): boolean {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canon((v as Fields)[k])]),
          )
        : v;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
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
function putBack(docs: Docs, t: Copy, tagsNow: () => Map<string, string>): void {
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
  if (t.table === "tasks") {
    const task = fields as unknown as TaskFields;
    const project =
      task.project !== undefined && docs.get("projects", task.project) ? task.project : undefined;
    const named = !task.tags.length
      ? []
      : t.tagIds
        ? t.tagIds.flatMap((g) => tagsNow().get(g) ?? [])
        : task.tags.filter((n) => [...tagsNow().values()].includes(n));
    fields = { ...fields, tags: named };
    if (project === undefined) delete fields.project;
  }
  docs.untrashed(t.seq);
  docs.insert(t.table, fields, t.id);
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
    .flatMap(({ id, seq }) => {
      const t = docs.trashed<Fields>(id, seq);
      if (!t || seen.has(t.seq)) return [];
      seen.add(t.seq);
      return [{ ...t, id }];
    })
    .sort((a, b) => PARENTS_FIRST[a.table] - PARENTS_FIRST[b.table]);
  // The tags table is read once, and only when a tag or a tagged task comes back.
  const tagsNow = tagReader(docs);
  const undo: UndoBefore[] = [];
  for (const t of copies) {
    putBack(docs, t, tagsNow);
    undo.push({ table: t.table, id: t.id, before: null } as UndoBefore);
  }
  return { undo };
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
