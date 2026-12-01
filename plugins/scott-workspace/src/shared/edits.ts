// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/edits.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// What common edits change, shared by desktop and mobile: moving tasks between groups, manual
// reordering, and the tag and project rules. The apps run the ops these return.
import type { Model } from "./model";
import type { Op } from "./ops";
import { rankOf, type GroupTarget } from "./tasksModel";
import type { Task } from "./types";

/** Every tag color shares OKLCH 70% / 0.14, like the defaults; only the hue changes. */
/** The colours a new tag takes in turn: the theme's terminal hues (yoji stepped OKLCH hues), then its muted grey. */
export const TAG_COLORS = [1, 3, 2, 6, 4, 5, 9, 11, 10, 14, 12, 13]
  .map((n) => `var(--ansi-${n})`)
  .concat("var(--muted-foreground)");

/** What quick add can match after a `#`: lowercase letters, numbers and hyphens. */
export const tagSlug = (raw: string): string => raw.trim().toLowerCase().replace(/\s+/g, "-");

/** Why a tag name can't be used, or null when it can. */
export function tagNameError(m: Model, name: string, except?: string): string | null {
  if (!name) return "Name the tag";
  if (m.tags.some((g) => g.name === name && g._id !== except))
    return `A tag named ${name} already exists`;
  return null;
}

/** The ops that move tasks into a group: status, priority, project or first tag changes to match it. */
export function moveToGroupOps(ts: readonly Task[], target: GroupTarget): Op[] {
  return ts.flatMap((t): Op[] => {
    if ("status" in target)
      return t.status === target.status
        ? []
        : [{ kind: "setStatus", ids: [t._id], status: target.status }];
    if ("priority" in target)
      return (t.priority || 0) === target.priority
        ? []
        : [{ kind: "setPriority", ids: [t._id], priority: target.priority }];
    if ("project" in target)
      return (t.project ?? null) === target.project
        ? []
        : [{ kind: "updateTask", id: t._id, patch: { project: target.project } }];
    const tags = target.tag ? [target.tag, ...t.tags.filter((x) => x !== target.tag)] : [];
    return tags.join() === t.tags.join()
      ? []
      : [{ kind: "updateTask", id: t._id, patch: { tags } }];
  });
}

/** The ops that drop a task before another one (or at the end of a group), joining the group if it came from another. */
export function reorderOps(
  t: Task,
  beforeId: string | null,
  group: { items: readonly Task[]; target?: GroupTarget },
): Op[] {
  const items = group.items.filter((x) => x._id !== t._id).sort((a, b) => rankOf(a) - rankOf(b));
  const i = beforeId ? items.findIndex((x) => x._id === beforeId) : items.length;
  const prev = items[i - 1],
    next = items[i];
  const rank =
    prev && next
      ? (rankOf(prev) + rankOf(next)) / 2
      : prev
        ? rankOf(prev) + 1024
        : next
          ? rankOf(next) - 1024
          : rankOf(t);
  const ops: Op[] = [{ kind: "updateTask", id: t._id, patch: { rank } }];
  if (group.target && !group.items.some((x) => x._id === t._id))
    ops.push(...moveToGroupOps([t], group.target));
  return ops;
}

/** The `order` that puts an item before another one (null: last), for tags and projects. */
export function orderBefore(
  list: readonly { _id: string; order: number }[],
  id: string,
  beforeId: string | null,
): number {
  const rest = list.filter((x) => x._id !== id);
  const i = beforeId ? rest.findIndex((x) => x._id === beforeId) : rest.length;
  const prev = rest[i - 1],
    next = rest[i];
  return prev && next
    ? (prev.order + next.order) / 2
    : prev
      ? prev.order + 1
      : next
        ? next.order - 1
        : 0;
}
