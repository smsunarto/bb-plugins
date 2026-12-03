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
import { batchOp, op, paletteColor, undoEntry, writeId } from "./validators";

const tooMany = `One change can touch at most ${TASK_LIMIT} tasks`;
/** Refuses a write naming more than TASK_LIMIT tasks, however its ops are split, or carrying more ops than that. */
const withinLimit =
  <T>(ops: (v: T) => readonly Op[]) =>
  (v: T, ctx: z.RefinementCtx) => {
    if (!withinTaskLimit(ops(v))) ctx.addIssue({ code: "custom", message: tooMany });
  };

/**
 * Each task whose text a write wrote, with the revisions it left for the fields it wrote, and only those: a save's
 * reply names the revision it left, never one for a field the client hasn't read.
 */
const versions = z
  .record(z.string(), z.object({ title: z.number().optional(), notes: z.number().optional() }))
  .optional();
const written = { undo: z.array(undoEntry), revision: z.number(), versions };
/** `seq` names the trashed copy (Docs.trash); items from before copies were numbered name only the id. */
const trashed = z.array(
  z.object({
    table: z.enum(["tasks", "projects", "tags"]),
    id: z.string().max(64),
    seq: z.number().int().optional(),
  }),
);
/** How many trashed copies "Recently trashed" lists. */
export const RECENT_TRASH = 20;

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
    /** `wid` names the write: the version a text save leaves, and a deletion's tombstone (validators.ts writeId). */
    input: z.object({ op, wid: writeId.optional() }).superRefine(withinLimit((v) => [v.op as Op])),
    output: z.object({ ...written, taskId: z.string().optional() }),
  },
  /** Several task edits as one transaction and one undo step, for bulk actions on picked rows. */
  batch: {
    input: z
      .object({ ops: z.array(batchOp), wid: writeId.optional() })
      .superRefine(withinLimit((v) => v.ops as Op[])),
    output: z.object(written),
  },
  /** undo:restore. */
  restore: {
    input: z
      .object({ entries: z.array(undoEntry), wid: writeId.optional() })
      // Undo replays what one write changed, and a tag rename or project delete may reach more than TASK_LIMIT tasks.
      .refine(
        (v) => v.entries.length <= RESTORE_LIMIT,
        `One undo can restore at most ${RESTORE_LIMIT} items`,
      ),
    /** All or nothing: refused, writing nothing, when anything the undo would put back changed since. */
    /** `revs`: each entry's document's row version after the undo, for rebaseUndo. */
    /** `trashed`: the documents it moved to the trash (undoing a create), for `untrash`. */
    /** Optional: a reply kept for a write id before undo trashed anything (round 15) has none, and replays as kept. */
    output: z.object({
      revision: z.number(),
      revs: z.array(z.number()),
      trashed: trashed.optional(),
      /** What it wrote over, for Redo. Optional: a reply kept before Redo (round 16) has none, and replays as kept. */
      undo: z.array(undoEntry).optional(),
      versions,
    }),
  },
  /** Puts back documents undo moved to the trash; its undo moves them there again. */
  untrash: {
    input: z.object({ items: trashed.max(RESTORE_LIMIT), wid: writeId.optional() }),
    output: z.object(written),
  },
  /**
   * Trashed copies, newest first, for "Recently trashed": a page at a time (`before`, the last `seq` shown), those whose
   * label holds every word of `q`. Reads only. Null asks for the newest page, as pages from before search sent.
   */
  trash: {
    input: z
      .object({ q: z.string().max(100).optional(), before: z.number().int().optional() })
      .nullable(),
    output: z.object({
      items: z.array(
        z.object({
          seq: z.number(),
          id: z.string(),
          table: z.enum(["tasks", "projects", "tags"]),
          name: z.string(),
          num: z.number().nullable(),
          trashedAt: z.number(),
        }),
      ),
      /** Whether an older page is left. */
      more: z.boolean().optional(),
    }),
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
