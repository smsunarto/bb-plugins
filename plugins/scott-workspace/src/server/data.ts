// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/data.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// Everything the app shows, in one read, and what changed since a revision. yoji split its reads into paged Convex
// queries so an edit resent only its page; here the page reads the whole store once, then only the documents each
// change signal says moved on (`changes`).
import { DEFAULT_TAGS, type Project, type Tag, type Task, type TagFields } from "../shared/types";
import type { Docs } from "./docs";
import { byOrder } from "../shared/order";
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
  const tasks = docs.allVersioned<Task>("tasks");
  const last = c ?? tasks.reduce((m, t) => Math.max(m, t.num), 0);
  return {
    tasks,
    sessions: [],
    tags: docs.all<Tag>("tags").sort(byOrder),
    projects: docs.all<Project>("projects").sort(byOrder),
    nextNum: last + 1,
    revision: docs.revision(),
  };
}

/**
 * What changed after revision `since`: the documents written since, whole, and the ids deleted since. A client holding
 * the snapshot at `since` applies it to reach `revision`, so a one-field edit costs one document, not the whole store.
 */
export interface WorkspaceChanges {
  since: number;
  revision: number;
  tasks: Task[];
  tags: Tag[];
  projects: Project[];
  /** Each id deleted since, with the client write that deleted it when that write named one (Docs.writer). */
  deleted: { id: string; table: "tasks" | "projects" | "tags"; wid?: string }[];
  nextNum: number;
}

export function changes(docs: Docs, since: number): WorkspaceChanges {
  const c = docs.counter("tasks");
  return {
    since,
    revision: docs.revision(),
    tasks: docs.since<Task>("tasks", since),
    tags: docs.since<Tag>("tags", since),
    projects: docs.since<Project>("projects", since),
    deleted: docs.deletedSince(since),
    nextNum: (c ?? docs.topNum()) + 1,
  };
}

/**
 * Seeds the default tags and the task counter on the store's first start. The counter exists from then on, so a store
 * whose tags were all deleted stays without tags. Safe to call every time. Call it inside Docs.transaction.
 */
export function init(docs: Docs): void {
  const first = docs.counter("tasks") === null;
  if (first && !docs.all<TagFields>("tags").length)
    for (const t of DEFAULT_TAGS) docs.insert("tags", t);
  counter(docs);
  docs.giveSubtaskIds();
}
