// The backend's RPC contract, shared by server.ts and the sidebar bundle. bb's
// cached reads validate inputs and derive tags from it in the browser, so it
// lives apart from the backend's handlers and storage.
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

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
  groups: "groups",
} as const;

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

export const gtdSidebarRpcContract = defineRpcContract({
  listLifecycle: {
    experimental_description: "Every snoozed thread with its wake time.",
    input: z.object({}),
    output: z.object({ rows: lifecycleRowsSchema }),
    tags: () => [GTD_TAGS.lifecycle],
  },
  /** Family folds, kept in the `expandedThreads` preference: families start folded. */
  listCollapsedThreads: {
    experimental_description: "List which of the given thread families are folded.",
    input: z.object({ familyIds: z.array(nonEmptyId).default([]) }),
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
  nextActionThread: {
    input: z.object({ excludeThreadId: nonEmptyId.optional() }),
    output: z.object({ threadId: z.string().nullable() }),
  },
});
