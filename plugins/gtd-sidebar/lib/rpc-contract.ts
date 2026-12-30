// The backend's RPC contract, shared by server.ts and the sidebar bundle. bb's
// cached reads validate inputs and derive tags from it in the browser, so it
// lives apart from the backend's handlers and storage.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import * as z from "zod";

/**
 * Tags on the backend's cached reads. A write invalidates its tag in every
 * window: the backend calls `bb.rpc.experimental_invalidate` wherever the
 * data changes, so RPC, CLI and background writes refresh the same reads.
 */
export const GTD_TAGS = {
  lifecycle: "lifecycle",
  collapsed: "collapsed",
  automation: "automation",
  autoSettle: "autoSettle",
  blocked: "blocked",
  groups: "groups",
  projectFolders: "projectFolders",
} as const;

/** bb's own harness, whose threads run any maker's model. */
export const HARNESS_PROVIDER_ID = "bb-harness";
/** One thread's model, refreshed by itself. */
export const modelTag = (threadId: string) => `model:${threadId}`;

export const autoSettleBehaviorSchema = z.enum(["default", "never"]);
export type AutoSettleBehavior = z.infer<typeof autoSettleBehaviorSchema>;

export const threadGroupSchema = z.object({
  id: z.string(),
  name: z.string(),
  icon: z.string(),
  collapsed: z.boolean(),
  createdAt: z.number(),
  updatedAt: z.number(),
  threadIds: z.array(z.string()),
});
export type ThreadGroupRecord = z.infer<typeof threadGroupSchema>;

const projectFolderSchema = z.object({
  projectId: z.string(),
  /** On the user's machine when the project has a folder there, else on `machine`. */
  path: z.string(),
  machine: z.string(),
  /** The user's machine's file manager; null when the folder can't be opened there. */
  opensIn: z.enum(["finder", "other"]).nullable(),
});
export type ProjectFolder = z.infer<typeof projectFolderSchema>;

const threadIdSchema = z.object({ threadId: z.string().trim().min(1) });
const nonEmptyId = z.string().trim().min(1);
const groupNameSchema = z.string().trim().min(1).max(120);
const groupIconSchema = z.string().trim().min(1).max(64);
const groupsListOutputSchema = z.object({ groups: z.array(threadGroupSchema) });
const groupsWriteOutputSchema = z.object({
  ok: z.boolean(),
  groups: z.array(threadGroupSchema),
});
const lifecycleRowsSchema = z.array(
  z.object({
    threadId: z.string(),
    snoozedUntil: z.number(),
    snoozedAt: z.number(),
  }),
);
const lifecycleWriteSchema = z.object({
  ok: z.boolean(),
  /** Why a write was refused; set only with `ok: false`. */
  reason: z.string().optional(),
  rows: lifecycleRowsSchema,
});

const blockedMarksSchema = z.object({
  marks: z.array(z.object({ threadId: z.string(), reason: z.string(), markedAt: z.number() })),
});

export const gtdSidebarRpcContract = defineRpcContract({
  listLifecycle: {
    experimental_description: "Every snoozed thread with its wake time.",
    input: z.object({}),
    output: z.object({ rows: lifecycleRowsSchema }),
    tags: () => [GTD_TAGS.lifecycle],
  },
  /** Family folds, kept in the `expandedThreads` preference: families start folded. */
  listExpandedThreads: {
    experimental_description: "Thread families left open.",
    input: z.object({}),
    output: z.object({ threadIds: z.array(z.string()) }),
    tags: () => [GTD_TAGS.collapsed],
  },
  setThreadCollapsed: {
    experimental_description: "Fold or unfold one thread family.",
    input: z.object({ threadId: nonEmptyId, collapsed: z.boolean() }),
    output: z.object({ expandedThreadIds: z.array(z.string()) }),
  },
  /** Threads the user shelved on Automation, kept in plugin KV. */
  listAutomationThreads: {
    experimental_description: "List the threads shelved on Automation.",
    input: z.object({}),
    output: z.object({ threadIds: z.array(z.string()) }),
    tags: () => [GTD_TAGS.automation],
  },
  snooze: {
    experimental_description: "Park a thread and its family until an absolute wake time.",
    input: z.object({
      threadId: nonEmptyId,
      // Absolute wake time, so a snooze means the same thing on every device.
      snoozedUntil: z.number().int().positive(),
    }),
    output: lifecycleWriteSchema,
  },
  unsnooze: {
    experimental_description: "Wake a snoozed thread and its family now.",
    input: threadIdSchema,
    output: lifecycleWriteSchema,
  },
  /** No method here marks a thread: only its own agent can, with the `mark_blocked` tool. */
  listBlocked: {
    experimental_description: "The threads that marked themselves blocked, with their reasons.",
    input: z.object({}),
    output: blockedMarksSchema,
    tags: () => [GTD_TAGS.blocked],
  },
  clearBlocked: {
    experimental_description: "Take back a thread's blocked mark.",
    input: threadIdSchema,
    output: blockedMarksSchema,
  },
  listAutoSettle: {
    input: z.object({}),
    output: z.object({ overrides: z.record(z.string(), autoSettleBehaviorSchema) }),
    tags: () => [GTD_TAGS.autoSettle],
  },
  setAutoSettle: {
    input: z.object({ threadId: nonEmptyId, behavior: autoSettleBehaviorSchema }),
    output: z.object({
      ok: z.literal(true),
      threadId: z.string(),
      behavior: autoSettleBehaviorSchema,
    }),
  },
  listGroups: {
    input: z.object({}),
    output: groupsListOutputSchema,
    tags: () => [GTD_TAGS.groups],
  },
  createGroup: {
    input: z.object({
      name: groupNameSchema,
      icon: groupIconSchema.optional(),
      threadIds: z.array(nonEmptyId).optional(),
    }),
    output: z.object({ group: threadGroupSchema, groups: z.array(threadGroupSchema) }),
  },
  updateGroup: {
    input: z.object({
      groupId: nonEmptyId,
      name: groupNameSchema.optional(),
      icon: groupIconSchema.optional(),
      collapsed: z.boolean().optional(),
    }),
    output: z.object({ group: threadGroupSchema.nullable(), groups: z.array(threadGroupSchema) }),
  },
  deleteGroup: {
    input: z.object({ groupId: nonEmptyId }),
    output: groupsWriteOutputSchema,
  },
  addThreadsToGroup: {
    input: z.object({ groupId: nonEmptyId, threadIds: z.array(nonEmptyId).min(1) }),
    output: groupsWriteOutputSchema,
  },
  removeThreadsFromGroup: {
    input: z.object({ threadIds: z.array(nonEmptyId).min(1) }),
    output: groupsWriteOutputSchema,
  },
  /** Each project's folder: the one on the user's machine where it has one. */
  listProjectFolders: {
    input: z.object({}),
    output: z.object({ folders: z.array(projectFolderSchema) }),
    tags: () => [GTD_TAGS.projectFolders],
  },
  /** Shows a project's folder in the user's machine's file manager, or says why it could not. */
  openProjectFolder: {
    // Only the project: the server looks up its machine and path.
    input: z.object({ projectId: nonEmptyId }).strict(),
    output: z.object({ failure: z.string().nullable() }),
  },
  /** The model each bb harness thread last ran on; null before its first turn. */
  threadModels: {
    experimental_description: "The model each thread last ran on.",
    input: z.object({ keys: z.array(nonEmptyId).max(500) }),
    output: z.record(z.string(), z.string().nullable()),
    keyTags: (threadId) => [modelTag(threadId)],
  },
  nextActionThread: {
    input: z.object({ excludeThreadId: nonEmptyId.optional() }),
    output: z.object({ threadId: z.string().nullable() }),
  },
});
