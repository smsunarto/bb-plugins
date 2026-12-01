// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/tags.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Tag create, edit and delete. Call each inside Docs.transaction.
import type { TagFields, TaskFields } from "../shared/types";
import type { Docs } from "./docs";
import { isPaletteColor } from "../shared/palette";
import { WorkspaceError, type UndoBefore } from "./lib";
import { TAG_NAME } from "./validators";

const MAX_NAME = TAG_NAME.max;

/** Tag names are what quick add matches after a `#`, so they stay lowercase letters, numbers and hyphens. */
function cleanName(raw: string): string {
  const name = raw.trim().toLowerCase();
  if (!name) throw new WorkspaceError("Name the tag");
  if (name.length > MAX_NAME)
    throw new WorkspaceError(`Tag names are at most ${MAX_NAME} characters`);
  if (!TAG_NAME.shape.test(name))
    throw new WorkspaceError("Tag names use letters, numbers and hyphens");
  return name;
}

function cleanColor(raw: string): string {
  const color = raw.trim();
  if (!isPaletteColor(color)) throw new WorkspaceError("Pick one of the offered colors");
  return color;
}

function assertFree(docs: Docs, name: string, except?: string): void {
  const dup = docs.all<TagFields>("tags").find((g) => g.name === name);
  if (dup && dup._id !== except) throw new WorkspaceError(`A tag named ${name} already exists`);
}

/** Renames a tag on every task that uses it, or removes it when `to` is null. */
function retag(docs: Docs, from: string, to: string | null, undo: UndoBefore[]): void {
  for (const t of docs.all<TaskFields>("tasks")) {
    if (!t.tags.includes(from)) continue;
    const { _id, _creationTime, ...before } = t;
    void _creationTime;
    const tags = to
      ? [...new Set(t.tags.map((x) => (x === from ? to : x)))]
      : t.tags.filter((x) => x !== from);
    docs.patch<TaskFields>("tasks", _id, { tags });
    undo.push({ table: "tasks", id: _id, before });
  }
}

export function create(
  docs: Docs,
  a: { name: string; color: string },
): { id: string; undo: UndoBefore[] } {
  const name = cleanName(a.name),
    color = cleanColor(a.color);
  assertFree(docs, name);
  const last = docs.all<TagFields>("tags").reduce((m, g) => Math.max(m, g.order), -1);
  const id = docs.insert("tags", { name, color, order: last + 1 });
  return { id, undo: [{ table: "tags", id, before: null }] };
}

/** Renaming carries the new name to every task's tags. */
export function update(
  docs: Docs,
  a: { id: string; name?: string; color?: string; order?: number },
): { undo: UndoBefore[] } {
  const cur = docs.get<TagFields>("tags", a.id);
  if (!cur) throw new WorkspaceError("That tag no longer exists");
  const patch: Partial<TagFields> = {};
  const undo: UndoBefore[] = [];
  if (a.name !== undefined) {
    const name = cleanName(a.name);
    if (name !== cur.name) {
      assertFree(docs, name, cur._id);
      patch.name = name;
      retag(docs, cur.name, name, undo);
    }
  }
  if (a.color !== undefined) patch.color = cleanColor(a.color);
  if (a.order !== undefined) patch.order = a.order;
  const { _id, _creationTime, ...before } = cur;
  void _id;
  void _creationTime;
  docs.patch<TagFields>("tags", cur._id, patch);
  undo.push({ table: "tags", id: a.id, before });
  return { undo };
}

/** Deleting a tag removes it from every task; the tasks stay. */
export function remove(docs: Docs, { id }: { id: string }): { undo: UndoBefore[] } {
  const cur = docs.get<TagFields>("tags", id);
  if (!cur) return { undo: [] };
  const { _id, _creationTime, ...before } = cur;
  void _id;
  void _creationTime;
  const undo: UndoBefore[] = [{ table: "tags", id, before }];
  retag(docs, cur.name, null, undo);
  docs.delete("tags", cur._id);
  return { undo };
}
