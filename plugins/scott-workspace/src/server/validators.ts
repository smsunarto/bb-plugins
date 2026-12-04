// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, convex/validators.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The shapes the plugin's RPC accepts, as zod schemas in place of Convex validators. Sessions and their calendar
// mirror are not part of this plugin, so no op may name one.
import { z } from "zod";
import { TASK_LIMIT } from "../shared/limits";
import { isPaletteColor } from "../shared/palette";
import { Docs, type Table } from "./docs";

/** A tag or project colour: one of the theme colours the pickers offer (shared/palette.ts). */
export const paletteColor = z.string().refine(isPaletteColor, "Pick one of the offered colors");

/** Ids as the store makes them (Docs.newId); the reader takes no other shape. */
const docId = (table: Table, what: string) =>
  z.string().refine((id) => Docs.isId(table, id), `Not a ${what} id`);
export const taskId = docId("tasks", "task");
export const projectId = docId("projects", "project");
export const tagId = docId("tags", "tag");

export const status = z.enum([
  "backlog",
  "todo",
  "progress",
  "review",
  "blocked",
  "done",
  "canceled",
]);

export const taskOwner = z.object({
  id: z.string(),
  name: z.string(),
  avatar: z.string().optional(),
});
/** A subtask's id (ops.ts newSubtaskId): no ":", which row keys and kept-text slots split on. */
const subtaskId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const checklistItem = z.object({
  /** Optional only for pages from before subtask ids, whose whole-list writes the server gives ids (withSubtaskIds). */
  id: subtaskId.optional(),
  text: z.string(),
  done: z.boolean(),
  date: z.string().optional(),
  status: status.optional(),
  owner: taskOwner.optional(),
});

export const taskFields = z.object({
  num: z.number(),
  title: z.string(),
  notes: z.string(),
  status,
  priority: z.number(),
  tags: z.array(z.string()),
  length: z.number(),
  day: z.string().optional(),
  due: z.string().optional(),
  link: z.string(),
  checklist: z.array(checklistItem),
  createdAt: z.number(),
  updatedAt: z.number(),
  completedAt: z.number().optional(),
  /** Manual order; tasks without one sort by number. */
  rank: z.number().optional(),
  /** The project this task belongs to (a projects id). */
  project: z.string().optional(),
  aiDraft: z.literal("claude").optional(),
  owner: taskOwner.optional(),
});

export const projectFields = z.object({
  /** Named, without outer spaces, as projects.ts stores it. */
  name: z.string().refine((n) => n.length > 0 && n.trim() === n, "Name the project"),
  color: paletteColor,
  order: z.number(),
  createdAt: z.number(),
  icon: z.string().optional(),
});

/** Tag names are what quick add matches after a `#`: lowercase letters, numbers and hyphens (tags.ts cleans to this). */
export const TAG_NAME = { max: 32, shape: /^[a-z0-9][a-z0-9-]*$/ } as const;
export const tagFields = z.object({
  name: z.string().max(TAG_NAME.max).regex(TAG_NAME.shape),
  color: paletteColor,
  order: z.number(),
});

/**
 * One document as an action found it (`before`, null when it didn't exist), with the row versions the action found it
 * at (`beforeRev`) and left it at (`afterRev`). Undo runs only while the document is still at `afterRev`, and puts back
 * `before` (src/server/undo.ts). Ids and fields pass the same checks a normal write's do.
 */
const rev = z.number().int().min(0);
export const undoEntry = z.union([
  z.object({
    table: z.literal("tasks"),
    id: taskId,
    before: taskFields.nullable(),
    beforeRev: rev,
    afterRev: rev,
  }),
  z.object({
    table: z.literal("projects"),
    id: projectId,
    before: projectFields.nullable(),
    beforeRev: rev,
    afterRev: rev,
  }),
  z.object({
    table: z.literal("tags"),
    id: tagId,
    before: tagFields.nullable(),
    beforeRev: rev,
    afterRev: rev,
  }),
]);
export type UndoEntry = z.infer<typeof undoEntry>;
/** An undo entry as a write records it, before the server adds the versions it found and left (finishUndo). */
export type UndoBefore = UndoEntry extends infer E ? Omit<E, "beforeRev" | "afterRev"> : never;

/** The tasks one op names: at most TASK_LIMIT, before repeats are dropped, so the list itself is bounded. */
const taskIds = z
  .array(z.string())
  .max(TASK_LIMIT, `One change can touch at most ${TASK_LIMIT} tasks`);

const newTask = z.object({
  title: z.string(),
  status,
  priority: z.number(),
  tags: z.array(z.string()),
  length: z.number(),
  notes: z.string(),
  link: z.string(),
  project: z.string().optional(),
  owner: taskOwner.optional(),
  aiDraft: z.literal("claude").optional(),
  checklist: z.array(checklistItem).optional(),
});

/** Plain field edits: title, notes, priority, tags, deadline (null clears it), link, checklist, manual rank. */
/**
 * The field revisions a typed title or description may replace (`r<rev>`, FieldVersions); saver.ts sends one. Other
 * tokens, such as the write ids an older page sent, are let through and name no revision (lib.ts checkTypedOver), so
 * that page asks Keep mine or Use theirs instead of failing for good.
 */
const versions = z.array(z.string().max(64)).max(12);
const typedOver = z.object({ title: versions.optional(), notes: versions.optional() }).optional();

/**
 * A client write id: the page names each write, so a resent request gets its first run's result back instead of
 * running again (server.ts), and a deletion's tombstone says which write made it (Docs.writer). Never a version. Pages
 * make `wr_<rev>_<random>` (data.ts newWid, docs.ts seenBy); `w_…` is the form earlier servers took, still taken from
 * pages loaded before them, and never read as naming a revision.
 */
export const writeId = z.string().regex(/^(?:w_[0-9a-z]{8,32}|wr_\d{1,10}_[0-9a-f]{20})$/);

/** A subtask write (ops.ts SubtaskEdit), naming its subtask by id; or a subtask, with its own id, added at the end. */
const subtaskEdit = z.union([
  z.object({ add: checklistItem.required({ id: true }) }).strict(),
  z
    .object({
      id: subtaskId,
      set: z
        .object({
          text: z.string(),
          done: z.boolean(),
          date: z.string().nullable(),
          status: status.nullable(),
          owner: taskOwner.nullable(),
        })
        .partial()
        .strict(),
    })
    .strict(),
  z.object({ id: subtaskId, remove: z.literal(true) }).strict(),
  z.object({ id: subtaskId, copy: subtaskId }).strict(),
  z.object({ id: subtaskId, move: z.literal(true), before: subtaskId.nullable() }).strict(),
]);

/** A change writes the whole subtask list or single subtasks, never both (runOps refuses it too). */
const oneSubtaskForm = (
  patch: { checklist?: unknown; subtasks?: unknown },
  ctx: z.RefinementCtx,
  path: (string | number)[],
) => {
  if (patch.checklist && patch.subtasks)
    ctx.addIssue({
      code: "custom",
      path: [...path, "subtasks"],
      message: "A change writes the whole subtask list or single subtasks, not both",
    });
};

const taskPatch = z.object({
  title: z.string().optional(),
  notes: z.string().optional(),
  priority: z.number().optional(),
  tags: z.array(z.string()).optional(),
  due: z.string().nullable().optional(),
  link: z.string().optional(),
  checklist: z.array(checklistItem).optional(),
  // No cap of its own, as `checklist` has none: TASK_LIMIT counts tasks, and this is one task's.
  subtasks: z.array(subtaskEdit).min(1).optional(),
  rank: z.number().optional(),
  project: z.string().nullable().optional(),
  owner: taskOwner.nullable().optional(),
});

/**
 * Every op yoji's tasks functions take, minus the session ones. `schedule` takes only a day (time null): a time would
 * make a calendar session, which this plugin doesn't have.
 */
export const op = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("createTask"),
    task: newTask,
    day: z.string().optional(),
    /** The new task's id, chosen by the page so it can open and edit the task before the server answers. */
    id: taskId.optional(),
    /** Workspace has no calendar: a new task with a time is refused rather than quietly given its day. */
    time: z.undefined().optional(),
  }),
  z
    .object({ kind: z.literal("updateTask"), id: z.string(), patch: taskPatch, from: typedOver })
    .superRefine((v, ctx) => {
      oneSubtaskForm(v.patch, ctx, ["patch"]);
      // Every title and description save replaces only text its window showed (saver.ts), so none goes without `from`.
      for (const field of ["title", "notes"] as const)
        if (v.patch[field] !== undefined && !v.from?.[field])
          ctx.addIssue({
            code: "custom",
            path: ["from", field],
            message: `A ${field} save names the versions it replaces`,
          });
    }),
  z.object({ kind: z.literal("setStatus"), ids: taskIds, status }),
  z.object({ kind: z.literal("setPriority"), ids: taskIds, priority: z.number() }),
  z.object({ kind: z.literal("setLength"), id: z.string(), length: z.number() }),
  z.object({
    kind: z.literal("schedule"),
    id: z.string(),
    day: z.string(),
    time: z.null(),
    length: z.number().optional(),
  }),
  z.object({ kind: z.literal("unschedule"), id: z.string() }),
  z.object({ kind: z.literal("setDay"), id: z.string(), day: z.string() }),
  z.object({ kind: z.literal("deleteTask"), id: z.string() }),
]);
export type WorkspaceOp = z.infer<typeof op>;

/** The edits a bulk action on picked rows is made of; each has the same fields and rules as its own op. */
export const batchOp = z.discriminatedUnion("kind", [
  // No titles or descriptions in bulk: those go one at a time through saver.ts with `from`. Strict, so one sent anyway
  // is refused rather than dropped.
  z
    .object({
      kind: z.literal("updateTask"),
      id: z.string(),
      patch: taskPatch.omit({ title: true, notes: true }).strict(),
    })
    .superRefine((v, ctx) => oneSubtaskForm(v.patch, ctx, ["patch"])),
  z.object({ kind: z.literal("setStatus"), ids: taskIds, status }),
  z.object({ kind: z.literal("setPriority"), ids: taskIds, priority: z.number() }),
  z.object({
    kind: z.literal("schedule"),
    id: z.string(),
    day: z.string(),
    time: z.null(),
    length: z.number().optional(),
  }),
  z.object({ kind: z.literal("unschedule"), id: z.string() }),
  z.object({ kind: z.literal("deleteTask"), id: z.string() }),
]);
export type WorkspaceBatchOp = z.infer<typeof batchOp>;
