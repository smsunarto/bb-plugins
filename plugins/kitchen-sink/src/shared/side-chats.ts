import { defineRpcContract } from "@get-bb/plugin-sdk";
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

export const sideChatCreateInputSchema = z.strictObject({
  parentThreadId: z.string().min(1).max(200),
  question: z.string().trim().min(1).max(16_000),
  quotedText: z.string().max(8_000).optional(),
});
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
