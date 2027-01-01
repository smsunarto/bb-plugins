import { defineRpcContract } from "@get-bb/plugin-sdk";
import * as z from "zod";

export const PROMPT_SUGGESTIONS_SETTING_KEY = "promptSuggestionsEnabled";
export const PROMPT_SUGGESTIONS_TAG = "prompt-suggestions";

export function promptSuggestionTag(threadId: string): string {
  return `prompt-suggestion:${threadId}`;
}

export const promptSuggestionSchema = z.object({
  threadId: z.string().min(1).max(256),
  turnKey: z.string().min(1).max(64),
  text: z.string().min(1).max(256),
});

export type PromptSuggestion = z.infer<typeof promptSuggestionSchema>;

export const promptSuggestionContract = defineRpcContract({
  promptSuggestion: {
    input: z.object({ threadId: z.string().min(1).max(256) }),
    output: z.object({ suggestion: promptSuggestionSchema.nullable() }),
    tags: ({ threadId }) => [PROMPT_SUGGESTIONS_TAG, promptSuggestionTag(threadId)],
  },
});
