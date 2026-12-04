// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/lib.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// What yoji's Convex mutations share, on the plugin's SQLite documents: the task counter, and runOps, which loads what
// ops touch, applies the shared rules (src/shared/ops.ts) and writes the result with an undo entry per document.
// Convex ran each mutation as a transaction; here the caller wraps runOps in Docs.transaction.
import {
  applyOp,
  Draft,
  editedSubtasks,
  opDeps,
  type DTask,
  type Op,
  type OpResult,
} from "../shared/ops";
import type { TaskFields } from "../shared/types";
import { distinctOps } from "../shared/limits";
import type { Docs } from "./docs";
import type { UndoBefore } from "./validators";

export type { UndoBefore };

/** A refusal the person should read, like Convex's ConvexError: the RPC answers with its message. */
export class WorkspaceError extends Error {}

/** A typed field the task no longer holds as the typist saw it: another window saved over it. Nothing is written. */
export class EditConflict extends WorkspaceError {}

/**
 * A write id the server can't vouch for: too old to tell whether it ran, made before ids took their current form, or
 * naming a read the store hasn't reached. Nothing is written, and nothing about the change itself was judged, so the
 * reply says why (`issues`): the page may send the same change again under a new id after reading.
 */
export class ReplayRefused extends EditConflict {
  readonly issues = [{ message: "too-old", path: ["wid"] }];
}

/** A typed field's task is gone: deleted (or its creation undone) in another window. Nothing is written. */
export class TaskGone extends WorkspaceError {}

/** The refusal a page from before subtask ids gets for a write it can only make by guessing which subtask is which. */
export const STALE_PAGE = "This page is out of date — reload to keep editing";

/**
 * Refuses subtask writes that can't land as made (ops.ts editedSubtasks): a subtask they name by id is gone, or a new
 * subtask's id is taken. Nothing is written, never to another subtask. A whole list (what pages before subtask ids
 * send) is taken only by a task with no subtasks, so no subtask's id is ever guessed from its text or place. A change
 * carrying both a whole list and single subtask writes is refused whichever call sent it.
 */
function checkSubtasks(d: Draft, op: Extract<Op, { kind: "updateTask" }>): void {
  const { checklist, subtasks } = op.patch;
  if (!subtasks && !checklist) return;
  if (checklist && subtasks)
    throw new WorkspaceError("A change writes the whole subtask list or single subtasks, not both");
  const t = d.tasks.get(op.id);
  if (!t) throw new TaskGone("This task was deleted in another window");
  if (checklist) {
    if (t.checklist.length) throw new EditConflict(STALE_PAGE);
    return;
  }
  if (!editedSubtasks(t.checklist, subtasks!))
    throw new EditConflict("This subtask changed in another window");
}

/** The task number counter, created on first use from the highest existing number. */
export function counter(docs: Docs): number {
  const value = docs.counter("tasks");
  if (value !== null) return value;
  const last = docs.topNum();
  docs.setCounter("tasks", last);
  return last;
}

function loadTask(docs: Docs, d: Draft, id: string): void {
  const t = docs.get<TaskFields>("tasks", id);
  if (t) d.addTask(t as DTask);
}

/** Writes a draft's changes and records each document's prior state for undo. */
function commit(docs: Docs, d: Draft, now: number, undo: UndoBefore[]): Map<string, string> {
  const ids = new Map<string, string>();
  for (const c of d.changes(now)) {
    if (c.table !== "tasks") continue;
    if (!c.before && c.after) {
      // A create that named its id keeps it (runOps checked it is unused); yoji's temporary ids get a new one.
      const id = docs.normalizeId("tasks", c.id)
        ? docs.insert("tasks", c.after, c.id)
        : docs.insert("tasks", c.after);
      ids.set(c.id, id);
      undo.push({ table: "tasks", id, before: null });
    } else if (c.before && c.after) {
      docs.replace("tasks", c.id, c.after);
      undo.push({ table: "tasks", id: c.id, before: c.before });
    } else if (c.before) {
      docs.delete("tasks", c.id);
      undo.push({ table: "tasks", id: c.id, before: c.before });
    }
  }
  return ids;
}

/**
 * Refuses a save unless each typed field is still at a revision it names (Docs field revisions), so it can't write
 * over another window's edit, even one that put the same text back. Only `r<rev>` names a revision: anything else, a
 * write id an older page sent included, names none. A save to a task that's gone is refused too, so the typist keeps
 * the text instead of hearing it was saved. Each field it names is marked as saved, so its revision rises even when the
 * text is already there.
 */
function checkTypedOver(
  docs: Docs,
  id: string,
  from: NonNullable<Extract<Op, { kind: "updateTask" }>["from"]>,
): void {
  const v = docs.fieldVersions(id);
  if (!v) throw new TaskGone("This task was deleted in another window");
  for (const field of ["title", "notes"] as const) {
    const bases = from[field];
    if (!bases) continue;
    if (!bases.includes(`r${v[field]}`))
      throw new EditConflict(
        `This ${field === "title" ? "title" : "description"} changed in another window`,
      );
    docs.saving(id, field);
  }
}

/** Refuses a create naming an id that's taken: by a task, or by a copy in the trash, which is restored under it. */
function checkNewId(docs: Docs, id: string): void {
  if (docs.get("tasks", id)) throw new WorkspaceError("A task with that id already exists");
  if (docs.inTrash(id)) throw new WorkspaceError("A task with that id is in the trash");
}

export interface OpReturn {
  undo: UndoBefore[];
  taskId?: string;
}

/**
 * Runs several ops on one draft, so a bulk edit is one write per document and one undo step whose entries hold each
 * document as it was before the first op. Returns the last op's new task id. Call it inside Docs.transaction.
 */
export function runOps(docs: Docs, given: Op[]): OpReturn {
  const ops = distinctOps(given);
  const d = new Draft();
  for (const id of new Set(ops.flatMap((op) => opDeps(op).tasks))) loadTask(docs, d, id);
  const now = Date.now(),
    undo: UndoBefore[] = [];
  let res: OpResult = {};
  for (const op of ops) {
    let num: number | undefined;
    if (op.kind === "createTask") {
      if (op.id !== undefined) checkNewId(docs, op.id);
      // Task numbers only rise: undo never gives one back, so no two tasks share a number.
      num = counter(docs) + 1;
      docs.setCounter("tasks", num);
    }
    if (op.kind === "updateTask" && op.from) checkTypedOver(docs, op.id, op.from);
    if (op.kind === "updateTask") checkSubtasks(d, op);
    res = applyOp(d, op, { now, num });
  }
  const ids = commit(docs, d, now, undo);
  // A save of text the task already held changes no field, but it's still a save: write the task so its revision rises
  // and a request typed over the old revision can't land after it.
  for (const id of docs.saved().keys()) {
    if (docs.written("tasks", id)) continue;
    const t = docs.get<TaskFields>("tasks", id);
    if (!t) continue;
    const { _id, _creationTime, ...fields } = t;
    void _id;
    void _creationTime;
    const from = docs.rowRev("tasks", id);
    docs.replace("tasks", id, fields);
    // It holds what it held: a copy an undo kept of what it wrote over still expects it (Redo).
    docs.movedCopies("tasks", id, from, docs.rowRev("tasks", id));
    undo.push({ table: "tasks", id, before: fields });
  }
  return { undo, taskId: res.taskId && (ids.get(res.taskId) ?? res.taskId) };
}
