// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/undo.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Puts documents back the way an action found them. yoji replaced each whole document; here only the fields the
// action changed go back, and a field edited since keeps its newer value (src/shared/undo.ts). A document the action
// deleted comes back under its old id, so nothing needs remapping.
import { restoreDoc } from "../shared/undo";
import type { Docs, Table } from "./docs";
import { counter } from "./lib";
import type { UndoBefore, UndoEntry } from "./validators";

type Stored = Record<string, unknown> & { _id: string; _creationTime: number };

/** A document's fields without its id and creation time, or null when it doesn't exist. */
function fieldsOf(docs: Docs, table: Table, id: string): Record<string, unknown> | null {
  const doc = docs.get<Record<string, unknown>>(table, id) as Stored | null;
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
    if (e.table === "counter") {
      out.push(e);
      continue;
    }
    const key = `${e.table}:${e.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...e, after: fieldsOf(docs, e.table, e.id) } as UndoEntry);
  }
  return out;
}

/** What restore does. `skipped` counts the documents with fields left alone because they changed since. Call it inside Docs.transaction. */
export function restoreEntries(docs: Docs, entries: UndoEntry[]): { skipped: number } {
  const now = Date.now();
  let skipped = 0;
  for (const e of entries) {
    if (e.table !== "counter") continue;
    if (counter(docs) === e.after) docs.setCounter("tasks", e.before);
  }
  // Tags and projects first, so a task restored onto a project finds it.
  for (const table of ["tags", "projects", "tasks"] as const) {
    for (const e of entries) {
      if (e.table !== table) continue;
      const cur = fieldsOf(docs, table, e.id);
      const r = restoreDoc<object>(cur, e.before, e.after, now);
      if (r.skipped.length) skipped++;
      if (r.next === "unchanged") continue;
      if (r.next === null) docs.delete(table, e.id);
      else if (cur) docs.replace(table, e.id, r.next);
      else docs.insert(table, r.next, e.id);
    }
  }
  return { skipped };
}
