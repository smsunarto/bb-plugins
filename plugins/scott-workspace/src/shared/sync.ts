// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/sync.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The pure half of the connection: the optimistic updates that apply the shared rules to a snapshot, and how undo puts
// documents back. yoji wrote these into Convex's optimistic local store; here each takes a snapshot and returns the
// next one, and renderer/src/data.ts layers them over the server's snapshot until the server catches up.
import type { ProjectCall, TagCall, UndoEntry, WorkspaceSnapshot } from "../server/contract";
import { applyOp, Draft, type DTask, type Op } from "./ops";
import type { Task } from "./types";

export type Snap = WorkspaceSnapshot;
export type { ProjectCall, TagCall, UndoEntry };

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

/** Puts the documents in undo entries back into a snapshot. */
export function restoreLocal(entries: UndoEntry[]) {
  return (snap: Snap): Snap => {
    const tasks = new Map(snap.tasks.map((t) => [t._id, t]));
    const projects = new Map(snap.projects.map((p) => [p._id, p]));
    const tags = new Map(snap.tags.map((g) => [g._id, g]));
    let nextNum = snap.nextNum;
    for (const e of entries) {
      if (e.table === "counter") {
        if (nextNum === e.after + 1) nextNum = e.before + 1;
      } else if (e.table === "tags") {
        if (!e.before) tags.delete(e.id);
        else
          tags.set(e.id, {
            _id: e.id,
            _creationTime: tags.get(e.id)?._creationTime ?? Date.now(),
            ...e.before,
          });
      } else if (e.table === "projects") {
        if (!e.before) projects.delete(e.id);
        else
          projects.set(e.id, {
            _id: e.id,
            _creationTime: projects.get(e.id)?._creationTime ?? Date.now(),
            ...e.before,
          });
      } else if (!e.before) tasks.delete(e.id);
      else
        tasks.set(e.id, {
          _id: e.id,
          _creationTime: tasks.get(e.id)?._creationTime ?? Date.now(),
          ...e.before,
        });
    }
    return {
      ...snap,
      tasks: [...tasks.values()],
      projects: [...projects.values()].sort((a, b) => a.order - b.order),
      tags: [...tags.values()].sort((a, b) => a.order - b.order),
      nextNum,
    };
  };
}

/** Undo entries with temporary ids swapped for the real ids an undo restored under. */
export function remapEntries(
  entries: UndoEntry[] | null,
  remap: Record<string, string>,
): UndoEntry[] | null {
  const m = (id: string) => remap[id] ?? id;
  return (
    entries?.map((e) => {
      if (e.table === "counter") return e;
      if (e.table === "tasks" && e.before?.project)
        return { ...e, id: m(e.id), before: { ...e.before, project: m(e.before.project) } };
      return { ...e, id: m(e.id) };
    }) ?? null
  );
}

/** A project edit on a snapshot. Deleting a project clears it from its tasks. */
export function optimisticProject(call: ProjectCall) {
  return (snap: Snap): Snap => {
    let projects = snap.projects;
    if (call.kind === "remove") projects = projects.filter((p) => p._id !== call.id);
    if (call.kind === "update")
      projects = projects
        .map((p) => (p._id === call.id ? { ...p, ...call, _id: p._id } : p))
        .sort((a, b) => a.order - b.order);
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
            .sort((a, b) => a.order - b.order);
    const tasks = snap.tasks.map((t) =>
      t.tags.includes(cur.name) ? { ...t, tags: swap(t.tags) } : t,
    );
    return { ...snap, tags, tasks };
  };
}
