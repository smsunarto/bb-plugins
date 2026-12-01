// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/data.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Everything the app shows, in one read: a personal task list stays small enough to sync whole. yoji split this into
// paged Convex queries so an edit resent only its page; here the client refetches the snapshot when the server says
// it changed, so the paging is gone.
import { DEFAULT_TAGS, type Project, type Tag, type Task, type TagFields } from "../shared/types";
import type { Docs } from "./docs";
import { counter } from "./lib";

export interface WorkspaceSnapshot {
  tasks: Task[];
  sessions: [];
  tags: Tag[];
  projects: Project[];
  nextNum: number;
  /** The store's revision when this was read; a client keeps the snapshot with the highest. */
  revision: number;
}

export function snapshot(docs: Docs): WorkspaceSnapshot {
  const c = docs.counter("tasks");
  const tasks = docs.all<Task>("tasks");
  const last = c ?? tasks.reduce((m, t) => Math.max(m, t.num), 0);
  return {
    tasks,
    sessions: [],
    tags: docs.all<Tag>("tags").sort((a, b) => a.order - b.order),
    projects: docs.all<Project>("projects").sort((a, b) => a.order - b.order),
    nextNum: last + 1,
    revision: docs.revision(),
  };
}

/** Seeds the default tags and the task counter on first start. Safe to call every time. Call it inside Docs.transaction. */
export function init(docs: Docs): void {
  if (!docs.all<TagFields>("tags").length) for (const t of DEFAULT_TAGS) docs.insert("tags", t);
  counter(docs);
}
