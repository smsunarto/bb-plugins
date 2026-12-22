import { defineRpcContract, type NewThreadRequest } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  SIDE_CHAT_STATUSES,
  SIDE_CHATS_CHANNEL,
  SIDE_CHATS_TAB_ID,
  isSideChatSignal,
  isSideChatTabTarget,
  matchSideChatSlashPrefix,
  parseSideChatSlashCommand,
  type ParsedSideChatCommand,
  type SideChatSignal,
  type SideChatStatus,
  type SideChatSummary,
  type SideChatTabTarget,
} from "./side-chats-core.ts";

export {
  SIDE_CHAT_STATUSES,
  SIDE_CHATS_CHANNEL,
  SIDE_CHATS_TAB_ID,
  isSideChatSignal,
  isSideChatTabTarget,
  matchSideChatSlashPrefix,
  parseSideChatSlashCommand,
  type ParsedSideChatCommand,
  type SideChatSignal,
  type SideChatStatus,
  type SideChatSummary,
  type SideChatTabTarget,
};

export const sideChatStatusSchema = z.enum(SIDE_CHAT_STATUSES);

export const sideChatSummarySchema = z.strictObject({
  id: z.string().min(1),
  parentThreadId: z.string().min(1),
  title: z.string().min(1),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  quotedText: z.string().nullable(),
  status: sideChatStatusSchema,
  lastMessagePreview: z.string().nullable(),
});

export const sideChatSignalSchema = z.strictObject({
  parentThreadId: z.string().min(1),
  sideChatThreadId: z.string().min(1).optional(),
  reason: z.enum(["created", "updated", "deleted"]),
});

export const sideChatListInputSchema = z.strictObject({
  parentThreadId: z.string().min(1).max(200),
});
export const sideChatListOutputSchema = z.strictObject({
  sideChats: z.array(sideChatSummarySchema),
});

/** What a new side chat starts from: where its parent runs, and the parent's model and mode. */
export type SideChatDefaults = Pick<NewThreadRequest, "projectId" | "providerId"> &
  Partial<Pick<NewThreadRequest, "model" | "reasoningLevel" | "serviceTier" | "permissionMode">> & {
    environmentId: string | null;
  };

export const sideChatDefaultsInputSchema = z.strictObject({
  parentThreadId: z.string().min(1).max(200),
});
export const sideChatDefaultsOutputSchema = z.object({
  projectId: z.string().min(1),
  environmentId: z.string().nullable(),
  providerId: z.string().min(1),
  model: z.string().optional(),
  reasoningLevel: z.string().optional(),
  serviceTier: z.string().optional(),
  permissionMode: z.string().optional(),
}) as unknown as z.ZodType<SideChatDefaults>;

/**
 * What the composer submitted, without its project and environment: a side chat always runs
 * where its parent does. bb validates the nested values when the thread is spawned.
 */
export type SideChatRequest = Omit<NewThreadRequest, "projectId" | "environment">;

const sideChatRequestSchema = z.object({
  providerId: z.string().min(1),
  model: z.string(),
  reasoningLevel: z.string(),
  permissionMode: z.string(),
  serviceTier: z.string().optional(),
  sessionOptions: z.unknown().optional(),
  executionInputSources: z.unknown(),
  input: z.array(z.looseObject({ type: z.string() })).min(1),
  sendAt: z.number().optional(),
  pluginSubmission: z.unknown().optional(),
}) as unknown as z.ZodType<SideChatRequest>;

const sideChatCreateBase = {
  parentThreadId: z.string().min(1).max(200),
  quotedText: z.string().max(8_000).optional(),
};
/** A question from `/side` or `/btw`, asked with the defaults, or what the composer submitted. */
export const sideChatCreateInputSchema = z.union([
  z.strictObject({ ...sideChatCreateBase, question: z.string().trim().min(1).max(16_000) }),
  z.strictObject({ ...sideChatCreateBase, request: sideChatRequestSchema }),
]);
export type SideChatCreateInput = z.infer<typeof sideChatCreateInputSchema>;
export const sideChatCreateOutputSchema = z.strictObject({
  sideChat: sideChatSummarySchema,
});

export const sideChatSendInputSchema = z.strictObject({
  sideChatThreadId: z.string().min(1).max(200),
  message: z.string().trim().min(1).max(16_000),
});
export const sideChatSendOutputSchema = z.strictObject({
  sideChatThreadId: z.string().min(1),
  delivery: z.string().min(1),
});

export const sideChatDeleteInputSchema = z.strictObject({
  sideChatThreadId: z.string().min(1).max(200),
});
export const sideChatDeleteOutputSchema = z.strictObject({
  deleted: z.boolean(),
  sideChatThreadId: z.string().min(1),
});

export const sideChatPromoteSummaryInputSchema = z.strictObject({
  parentThreadId: z.string().min(1).max(200),
  sideChatThreadId: z.string().min(1).max(200),
});
export const sideChatPromoteSummaryOutputSchema = z.strictObject({
  sideChatThreadId: z.string().min(1),
  title: z.string().min(1),
  snippet: z.string().min(1),
});

export const sideChatContract = defineRpcContract({
  sideChatList: {
    experimental_description: "List active ephemeral side chats for a parent thread.",
    input: sideChatListInputSchema,
    output: sideChatListOutputSchema,
  },
  sideChatDefaults: {
    experimental_description:
      "Read the project, environment, model and permission mode a new side chat starts from.",
    input: sideChatDefaultsInputSchema,
    output: sideChatDefaultsOutputSchema,
  },
  sideChatCreate: {
    experimental_description:
      "Spawn a hidden ephemeral side chat seeded with bounded parent thread context.",
    input: sideChatCreateInputSchema,
    output: sideChatCreateOutputSchema,
  },
  sideChatSend: {
    experimental_description: "Send a follow-up message to an existing ephemeral side chat.",
    input: sideChatSendInputSchema,
    output: sideChatSendOutputSchema,
  },
  sideChatDelete: {
    experimental_description: "Delete/archive an ephemeral side chat and remove its link.",
    input: sideChatDeleteInputSchema,
    output: sideChatDeleteOutputSchema,
  },
  sideChatPromoteSummary: {
    experimental_description:
      "Format a clean takeaway snippet from a side chat to insert into its parent thread.",
    input: sideChatPromoteSummaryInputSchema,
    output: sideChatPromoteSummaryOutputSchema,
  },
});
