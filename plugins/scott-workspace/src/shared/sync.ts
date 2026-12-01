// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/sync.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The pure half of the connection: the optimistic updates that apply the shared rules to a snapshot, and how undo puts
// documents back. yoji wrote these into Convex's optimistic local store; here each takes a snapshot and returns the
// next one, and renderer/src/data.ts layers them over the server's snapshot until the server catches up.
import type {
  ProjectCall,
  TagCall,
  UndoEntry,
  WorkspaceChanges,
  WorkspaceSnapshot,
} from "../server/contract";
import { applyOp, Draft, type DTask, type Op } from "./ops";
import { byCreation, byOrder } from "./order";
import type { Task } from "./types";

export type Snap = WorkspaceSnapshot;
export type { ProjectCall, TagCall, UndoEntry, WorkspaceChanges };

/**
 * The snapshot `changes` leads to from `snap`, or null when they don't line up (the changes start from another
 * revision), in which case the caller reads a whole snapshot instead.
 */
export function applyChanges(snap: Snap, ch: WorkspaceChanges): Snap | null {
  if (ch.since !== snap.revision) return null;
  const gone = new Set(ch.deleted.map((d) => d.id));
  const merge = <T extends { _id: string }>(held: T[], changed: T[]): T[] => {
    const byId = new Map(held.map((d) => [d._id, d]));
    for (const id of gone) byId.delete(id);
    for (const d of changed) byId.set(d._id, d);
    return [...byId.values()];
  };
  return {
    ...snap,
    tasks: merge(snap.tasks, ch.tasks).sort(byCreation),
    tags: merge(snap.tags, ch.tags).sort(byOrder),
    projects: merge(snap.projects, ch.projects).sort(byOrder),
    nextNum: ch.nextNum,
    revision: ch.revision,
  };
}

export interface OpReturn {
  undo: UndoEntry[];
  taskId?: string;
}

export function errorText(e: unknown): string {
  if (e instanceof Error) return e.message.split("\n")[0] ?? e.message;
  return String(e);
}

const withTime = (d: DTask): Task =>
  (d as Partial<Task>)._creationTime === undefined
    ? { ...d, _creationTime: Date.now() }
    : (d as Task);

/** The edits the batch RPC takes, all of them applied to one draft in order. */
export type BatchOp = Extract<
  Op,
  { kind: "updateTask" | "setStatus" | "setPriority" | "schedule" | "unschedule" | "deleteTask" }
>;

/** Applies ops in order to a snapshot, as one update, with the same rules the server runs. */
export function optimisticOps(ops: readonly Op[]) {
  return (snap: Snap): Snap => {
    const d = new Draft(snap.tasks);
    let nextNum = snap.nextNum;
    for (const op of ops) {
      applyOp(d, op, { now: Date.now(), num: nextNum });
      if (op.kind === "createTask") nextNum++;
    }
    return { ...snap, tasks: d.current().tasks.map(withTime), nextNum };
  };
}

/**
 * Undo on a snapshot, as the server does it (src/server/undo.ts): each document goes back to how the action found it.
 * The server refuses an undo when anything changed since; the page then drops this update with the write.
 */
export function restoreLocal(entries: UndoEntry[]) {
  return (snap: Snap): Snap => {
    const put = <T extends { _id: string; _creationTime: number }>(
      docs: readonly T[],
      table: UndoEntry["table"],
    ): T[] => {
      const byId = new Map(docs.map((d) => [d._id, d]));
      for (const e of entries) {
        if (e.table !== table) continue;
        const held = byId.get(e.id);
        if (e.before === null) byId.delete(e.id);
        else
          byId.set(e.id, {
            ...(e.before as object),
            _id: e.id,
            _creationTime: held?._creationTime ?? Date.now(),
          } as unknown as T);
      }
      return [...byId.values()];
    };
    return {
      ...snap,
      tasks: put(snap.tasks, "tasks").sort(byCreation),
      projects: put(snap.projects, "projects").sort(byOrder),
      tags: put(snap.tags, "tags").sort(byOrder),
    };
  };
}

/** A project edit on a snapshot. Deleting a project clears it from its tasks. */
export function optimisticProject(call: ProjectCall) {
  return (snap: Snap): Snap => {
    let projects = snap.projects;
    if (call.kind === "remove") projects = projects.filter((p) => p._id !== call.id);
    if (call.kind === "update")
      projects = projects
        .map((p) => (p._id === call.id ? { ...p, ...call, _id: p._id } : p))
        .sort(byOrder);
    const tasks =
      call.kind === "remove"
        ? snap.tasks.map((t) => (t.project === call.id ? { ...t, project: undefined } : t))
        : snap.tasks;
    return { ...snap, projects, tasks };
  };
}

/** A tag edit on a snapshot: renames and deletes reach every task using the tag. */
export function optimisticTag(call: TagCall) {
  return (snap: Snap): Snap => {
    if (call.kind === "create") return snap;
    const cur = snap.tags.find((g) => g._id === call.id);
    if (!cur) return snap;
    const to =
      call.kind === "update" && call.name?.trim() ? call.name.trim().toLowerCase() : cur.name;
    const swap = (names: string[]) =>
      call.kind === "remove"
        ? names.filter((n) => n !== cur.name)
        : [...new Set(names.map((n) => (n === cur.name ? to : n)))];
    const tags =
      call.kind === "remove"
        ? snap.tags.filter((g) => g._id !== cur._id)
        : snap.tags
            .map((g) =>
              g._id === cur._id
                ? { ...g, name: to, color: call.color ?? g.color, order: call.order ?? g.order }
                : g,
            )
            .sort(byOrder);
    const tasks = snap.tasks.map((t) =>
      t.tags.includes(cur.name) ? { ...t, tags: swap(t.tags) } : t,
    );
    return { ...snap, tags, tasks };
  };
}
