// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/lib.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// What yoji's Convex mutations share, on the plugin's SQLite documents: the task counter, and runOps, which loads what
// ops touch, applies the shared rules (src/shared/ops.ts) and writes the result with an undo entry per document.
// Convex ran each mutation as a transaction; here the caller wraps runOps in Docs.transaction.
import { applyOp, Draft, opDeps, type DTask, type Op, type OpResult } from "../shared/ops";
import type { TaskFields } from "../shared/types";
import type { Docs } from "./docs";
import type { UndoBefore } from "./validators";

export type { UndoBefore };

/** A refusal the person should read, like Convex's ConvexError: the RPC answers with its message. */
export class WorkspaceError extends Error {}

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

export interface OpReturn {
  undo: UndoBefore[];
  taskId?: string;
}

/**
 * Runs several ops on one draft, so a bulk edit is one write per document and one undo step whose entries hold each
 * document as it was before the first op. Returns the last op's new task id. Call it inside Docs.transaction.
 */
export function runOps(docs: Docs, ops: Op[]): OpReturn {
  const d = new Draft();
  for (const op of ops) for (const id of opDeps(op).tasks) loadTask(docs, d, id);
  const now = Date.now(),
    undo: UndoBefore[] = [];
  let res: OpResult = {};
  for (const op of ops) {
    let num: number | undefined;
    if (op.kind === "createTask") {
      if (op.id !== undefined && docs.get("tasks", op.id))
        throw new WorkspaceError("A task with that id already exists");
      const c = counter(docs);
      num = c + 1;
      docs.setCounter("tasks", num);
      undo.push({ table: "counter", before: c, after: num });
    }
    res = applyOp(d, op, { now, num });
  }
  const ids = commit(docs, d, now, undo);
  return { undo, taskId: res.taskId && (ids.get(res.taskId) ?? res.taskId) };
}
