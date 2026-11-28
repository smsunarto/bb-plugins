import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const PROMPT_SUGGESTIONS_SETTING_KEY = "promptSuggestionsEnabled";
export const PROMPT_SUGGESTION_CHANNEL = "prompt-suggestion";

export const promptSuggestionSchema = z.object({
  threadId: z.string().min(1),
  turnKey: z.string().min(1),
  text: z.string().min(1),
});

export type PromptSuggestion = z.infer<typeof promptSuggestionSchema>;

export const promptSuggestionRealtimePayloadSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("updated"),
    suggestion: promptSuggestionSchema,
  }),
  z.object({
    kind: z.literal("cleared"),
    /** Null clears every thread's cached suggestion, e.g. when the setting turns off. */
    threadId: z.string().min(1).nullable(),
  }),
]);

export type PromptSuggestionRealtimePayload = z.infer<typeof promptSuggestionRealtimePayloadSchema>;

export const promptSuggestionContract = defineRpcContract({
  promptSuggestion: {
    input: z.object({ threadId: z.string().min(1) }),
    output: z.object({ suggestion: promptSuggestionSchema.nullable() }),
  },
});
