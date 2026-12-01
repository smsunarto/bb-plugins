// The RPC the app calls in place of yoji's Convex functions. Every write answers with the undo entries yoji's mutations
// returned and the revision it left the store at; the server also publishes that revision on the `changed` realtime
// channel so other windows refetch.
//
// The app imports this file for its types only (`import type`), so zod stays out of the app bundle.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { WorkspaceSnapshot } from "./data";
import { batchOp, op, undoEntry } from "./validators";

/** The most edits one bulk action may carry. */
export const BATCH_MAX = 400;

const written = { undo: z.array(undoEntry), revision: z.number() };

const projectCall = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("create"), name: z.string(), color: z.string() }),
  z.object({
    kind: z.literal("update"),
    id: z.string(),
    name: z.string().optional(),
    color: z.string().optional(),
    order: z.number().optional(),
  }),
  z.object({ kind: z.literal("remove"), id: z.string() }),
]);
const tagCall = projectCall;

export const workspaceRpcContract = defineRpcContract({
  snapshot: {
    input: z.null(),
    output: z.custom<WorkspaceSnapshot>((value) => typeof value === "object" && value !== null),
  },
  /** One op: tasks:create, tasks:update, tasks:setStatus and the rest. */
  run: {
    input: z.object({ op }),
    output: z.object({ ...written, taskId: z.string().optional() }),
  },
  /** Several task edits as one transaction and one undo step, for bulk actions on picked rows. */
  batch: {
    input: z.object({
      ops: z
        .array(batchOp)
        .max(BATCH_MAX, `A bulk edit can change at most ${BATCH_MAX} tasks at once`),
    }),
    output: z.object(written),
  },
  /** undo:restore. */
  restore: {
    input: z.object({ entries: z.array(undoEntry) }),
    output: z.object({ remap: z.record(z.string(), z.string()), revision: z.number() }),
  },
  project: {
    input: z.object({ call: projectCall }),
    output: z.object({ ...written, id: z.string().optional() }),
  },
  tag: {
    input: z.object({ call: tagCall }),
    output: z.object({ ...written, id: z.string().optional() }),
  },
});

export type WorkspaceRpcContract = typeof workspaceRpcContract;
export type ProjectCall = z.infer<typeof projectCall>;
export type TagCall = z.infer<typeof tagCall>;
export type { WorkspaceSnapshot };
export type { UndoEntry, WorkspaceBatchOp, WorkspaceOp } from "./validators";
