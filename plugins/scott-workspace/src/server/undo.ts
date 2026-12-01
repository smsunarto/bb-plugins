// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/undo.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Puts documents back the way an action found them. Documents the action created are deleted; documents it deleted
// come back with new ids, returned in `remap` so the client can update older undo entries.
import type { ProjectFields, TagFields, TaskFields } from "../shared/types";
import type { Docs } from "./docs";
import { counter } from "./lib";
import type { UndoEntry } from "./validators";

/** What restore does. Call it inside Docs.transaction. */
export function restoreEntries(
  docs: Docs,
  entries: UndoEntry[],
): { remap: Record<string, string> } {
  const remap: Record<string, string> = {};
  for (const e of entries) {
    if (e.table !== "counter") continue;
    if (counter(docs) === e.after) docs.setCounter("tasks", e.before);
  }
  for (const table of ["tags", "projects"] as const) {
    for (const e of entries) {
      if (e.table !== table) continue;
      const cur = docs.get<TagFields | ProjectFields>(table, e.id);
      if (!e.before) {
        if (cur) docs.delete(table, e.id);
      } else if (cur) docs.replace(table, e.id, e.before);
      else remap[e.id] = docs.insert(table, e.before);
    }
  }
  for (const e of entries) {
    if (e.table !== "tasks") continue;
    const cur = docs.get<TaskFields>("tasks", e.id);
    if (!e.before) {
      if (cur) docs.delete("tasks", e.id);
      continue;
    }
    const before = { ...e.before };
    if (before.project && remap[before.project]) before.project = remap[before.project];
    if (cur) docs.replace("tasks", e.id, before);
    else remap[e.id] = docs.insert("tasks", before);
  }
  return { remap };
}
