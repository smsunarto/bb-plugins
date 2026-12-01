// The RPC the app calls in place of yoji's Convex functions. Every write answers with the undo entries yoji's mutations
// returned and the revision it left the store at; the server also publishes that revision on the `changed` realtime
// channel so other windows refetch.
//
// The app imports this file for its types only (`import type`), so zod stays out of the app bundle.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { WorkspaceChanges, WorkspaceSnapshot } from "./data";
import { RESTORE_LIMIT, TASK_LIMIT, withinTaskLimit } from "../shared/limits";
import type { Op } from "../shared/ops";
import { batchOp, op, paletteColor, undoEntry } from "./validators";

const tooMany = `One change can touch at most ${TASK_LIMIT} tasks`;
/** Refuses a write naming more than TASK_LIMIT tasks, however its ops are split, or carrying more ops than that. */
const withinLimit =
  <T>(ops: (v: T) => readonly Op[]) =>
  (v: T, ctx: z.RefinementCtx) => {
    if (!withinTaskLimit(ops(v))) ctx.addIssue({ code: "custom", message: tooMany });
  };

const written = { undo: z.array(undoEntry), revision: z.number() };

const projectCall = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("create"), name: z.string(), color: paletteColor }),
  z.object({
    kind: z.literal("update"),
    id: z.string(),
    name: z.string().optional(),
    color: paletteColor.optional(),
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
  /** What changed after the revision the page holds; see WorkspaceChanges. */
  changes: {
    input: z.object({ since: z.number().int().min(0) }),
    output: z.custom<WorkspaceChanges>((value) => typeof value === "object" && value !== null),
  },
  /** One op: tasks:create, tasks:update, tasks:setStatus and the rest. */
  run: {
    input: z.object({ op }).superRefine(withinLimit((v) => [v.op as Op])),
    output: z.object({ ...written, taskId: z.string().optional() }),
  },
  /** Several task edits as one transaction and one undo step, for bulk actions on picked rows. */
  batch: {
    input: z.object({ ops: z.array(batchOp) }).superRefine(withinLimit((v) => v.ops as Op[])),
    output: z.object(written),
  },
  /** undo:restore. */
  restore: {
    input: z
      .object({ entries: z.array(undoEntry) })
      // Undo replays what one write changed, and a tag rename or project delete may reach more than TASK_LIMIT tasks.
      .refine(
        (v) => v.entries.length <= RESTORE_LIMIT,
        `One undo can restore at most ${RESTORE_LIMIT} items`,
      ),
    /** `skipped`: documents with fields left as they were, because they changed after the action. */
    output: z.object({ skipped: z.number(), revision: z.number() }),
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
export type { WorkspaceChanges, WorkspaceSnapshot };
export type { UndoEntry, WorkspaceBatchOp, WorkspaceOp } from "./validators";
