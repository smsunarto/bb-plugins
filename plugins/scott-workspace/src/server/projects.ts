// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/projects.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Projects group tasks. Deleting one keeps its tasks and clears their project. Call each inside Docs.transaction.
// yoji checks `icon` against its project glyph set (src/shared/projectIcons.ts), which this plugin doesn't carry, so
// projects show the default glyph and no icon is accepted.
import type { ProjectFields, TaskFields } from "../shared/types";
import type { Docs } from "./docs";
import { isPaletteColor } from "../shared/palette";
import { WorkspaceError, type UndoBefore } from "./lib";

export function create(
  docs: Docs,
  a: { name: string; color: string },
): { id: string; undo: UndoBefore[] } {
  const name = a.name.trim();
  if (!name) throw new WorkspaceError("Name the project");
  if (!isPaletteColor(a.color)) throw new WorkspaceError("Pick one of the offered colors");
  const last = docs.all<ProjectFields>("projects").reduce((m, p) => Math.max(m, p.order), -1);
  const id = docs.insert("projects", {
    name,
    color: a.color,
    order: last + 1,
    createdAt: Date.now(),
  });
  return { id, undo: [{ table: "projects", id, before: null }] };
}

export function update(
  docs: Docs,
  { id, ...patch }: { id: string; name?: string; color?: string; order?: number },
): { undo: UndoBefore[] } {
  const cur = docs.get<ProjectFields>("projects", id);
  if (!cur) throw new WorkspaceError("That project no longer exists");
  if (patch.name !== undefined && !patch.name.trim()) throw new WorkspaceError("Name the project");
  if (patch.color !== undefined && !isPaletteColor(patch.color))
    throw new WorkspaceError("Pick one of the offered colors");
  const { _id, _creationTime, ...before } = cur;
  void _id;
  void _creationTime;
  docs.patch<ProjectFields>("projects", cur._id, {
    ...patch,
    ...(patch.name ? { name: patch.name.trim() } : {}),
  });
  return { undo: [{ table: "projects", id, before }] };
}

export function remove(docs: Docs, { id }: { id: string }): { undo: UndoBefore[] } {
  const cur = docs.get<ProjectFields>("projects", id);
  if (!cur) return { undo: [] };
  const { _id, _creationTime, ...before } = cur;
  void _id;
  void _creationTime;
  const undo: UndoBefore[] = [{ table: "projects", id, before }];
  for (const t of docs.all<TaskFields>("tasks")) {
    if (t.project !== id) continue;
    const { _id: tid, _creationTime: _, ...tb } = t;
    void _;
    undo.push({ table: "tasks", id: tid, before: tb });
    docs.patch<TaskFields>("tasks", tid, { project: undefined });
  }
  docs.delete("projects", cur._id);
  return { undo };
}
