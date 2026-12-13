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

/**
 * Why the server refuses a Redo when a document the undo wrote over changed since. Its copies stay, so the page offers
 * to open the list it names (renderer/src/data.ts `redo`).
 */
export const REDO_CHANGED = "Changed since; the replaced version is in Recently removed";
export type { ProjectCall, TagCall, UndoEntry, WorkspaceChanges };

/**
 * The snapshot `changes` leads to from `snap`, or null when they don't line up (the changes start from another
 * revision), in which case the caller reads a whole snapshot instead.
 */
export function applyChanges(snap: Snap, ch: WorkspaceChanges): Snap | null {
  if (ch.since !== snap.revision) return null;
  if (
    ch.revision === snap.revision &&
    ch.nextNum === snap.nextNum &&
    !ch.tasks.length &&
    !ch.tags.length &&
    !ch.projects.length &&
    !ch.deleted.length
  )
    return snap;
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

/**
 * Applies ops in order to a snapshot, as one update, with the same rules the server runs. `wid` is the write's id: a
 * title or description the ops set shows that as its version, as the server will store it (Docs field versions).
 */
export function optimisticOps(ops: readonly Op[], wid?: string) {
  return (snap: Snap): Snap => {
    const d = new Draft(snap.tasks);
    let nextNum = snap.nextNum;
    const versioned = new Map<string, ("title" | "notes")[]>();
    for (const op of ops) {
      const r = applyOp(d, op, { now: Date.now(), num: nextNum });
      if (op.kind === "createTask") {
        nextNum++;
        const id = r.taskId ?? op.id;
        if (id) versioned.set(id, ["title", "notes"]);
      }
      if (op.kind === "updateTask")
        versioned.set(op.id, [
          ...(versioned.get(op.id) ?? []),
          ...(["title", "notes"] as const).filter((f) => op.patch[f] !== undefined),
        ]);
    }
    const tasks = d.current().tasks.map((t) => {
      const fields = wid ? versioned.get(t._id) : undefined;
      const out = withTime(t);
      if (!fields?.length) return out;
      const v = { title: "", notes: "", ...out._v };
      for (const f of fields) v[f] = wid!;
      return { ...out, _v: v };
    });
    return { ...snap, tasks, nextNum };
  };
}

/**
 * After an undo, lets older undo steps accept what it restored: each document the undo put back holds again what it
 * held at the entry's `beforeRev`, now at a new row version (`revs`, in entry order). An older entry that expects
 * `beforeRev` expects the new one instead. Changes `stack` in place.
 */
export function rebaseUndo(
  stack: readonly (UndoEntry[] | null)[],
  undone: readonly UndoEntry[],
  revs: readonly number[],
): void {
  const moved = new Map<string, { from: number; to: number }>();
  undone.forEach((e, i) => {
    const to = revs[i];
    if (to !== undefined) moved.set(`${e.table}:${e.id}`, { from: e.beforeRev, to });
  });
  for (const entries of stack)
    for (const e of entries ?? []) {
      const m = moved.get(`${e.table}:${e.id}`);
      if (m && e.afterRev === m.from) e.afterRev = m.to;
    }
}

/**
 * Undo on a snapshot, as the server does it (src/server/undo.ts): each document goes back to how the action found it.
 * The server refuses an undo when anything changed since; the page then drops this update with the write. A restored
 * document carries no versions: the server gives it new ones, so nothing typed over it can pass for typed over another.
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
