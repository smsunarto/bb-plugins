// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/undo.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Puts documents back the way an action found them, all or nothing. yoji replaced each document with what the action
// found, over whatever had changed since. Here an undo runs only while every document it touches is exactly as the
// action left it, and it writes each one back exactly as the action found it, so undoing twice in a row walks back two
// actions. Anything changed since, in this window or another, refuses the whole undo and writes nothing; so does a
// restore that would leave the store in a state a normal write couldn't make (a duplicate tag name, a task naming a
// project or tag that's gone). Task numbers are never given back: undoing a create doesn't free its number.
import { sameValue } from "../shared/undo";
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
 * Completes a write's undo entries: one per document (the first `before` it recorded), each with the document as the
 * write left it. Call it inside the write's transaction, after the write.
 */
export function finishUndo(docs: Docs, entries: UndoBefore[]): UndoEntry[] {
  const seen = new Set<string>();
  const out: UndoEntry[] = [];
  for (const e of entries) {
    const key = `${e.table}:${e.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...e, after: fieldsOf(docs, e.table, e.id) } as UndoEntry);
  }
  return out;
}

/** Undoes one action, or refuses it with a WorkspaceError and writes nothing. Call it inside Docs.transaction. */
export function restoreEntries(docs: Docs, entries: UndoEntry[]): void {
  for (const e of entries)
    if (!sameValue(fieldsOf(docs, e.table, e.id), e.after)) throw new WorkspaceError(CHANGED_SINCE);
  for (const e of entries) {
    const exists = docs.get(e.table, e.id) !== null;
    if (e.before === null) {
      if (exists) docs.delete(e.table, e.id);
    } else if (exists) docs.replace(e.table, e.id, e.before);
    else docs.insert(e.table, e.before, e.id);
  }
  checkRestored(docs, entries);
}

/**
 * Throws (so the transaction writes nothing) when the restore left what no normal write could: two tags with one name,
 * a project or tag name the restore took away that a task still names, or a restored task naming one that's gone.
 */
function checkRestored(docs: Docs, entries: UndoEntry[]): void {
  const tags = docs.all<TagFields>("tags");
  const names = new Set(tags.map((g) => g.name));
  if (names.size !== tags.length) throw new WorkspaceError(CHANGED_SINCE);
  const projects = new Set(docs.all("projects").map((p) => p._id));
  const goneProjects = new Set<string>(),
    goneTags = new Set<string>();
  for (const e of entries) {
    if (e.table === "projects" && e.after && !projects.has(e.id)) goneProjects.add(e.id);
    if (e.table === "tags" && e.after && !names.has(e.after.name)) goneTags.add(e.after.name);
  }
  const restored = new Set(entries.filter((e) => e.table === "tasks" && e.before).map((e) => e.id));
  for (const t of docs.all<TaskFields>("tasks")) {
    const named = t.project !== undefined;
    if (named && goneProjects.has(t.project!)) throw new WorkspaceError(CHANGED_SINCE);
    if (t.tags.some((g) => goneTags.has(g))) throw new WorkspaceError(CHANGED_SINCE);
    if (!restored.has(t._id)) continue;
    if (named && !projects.has(t.project!)) throw new WorkspaceError(CHANGED_SINCE);
    if (t.tags.some((g) => !names.has(g))) throw new WorkspaceError(CHANGED_SINCE);
  }
}
