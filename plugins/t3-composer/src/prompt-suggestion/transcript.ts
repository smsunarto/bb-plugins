import type { BbPluginApi } from "@get-bb/plugin-sdk";

export type PromptSuggestionThreadEventRow = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>
>[number];
export type PromptSuggestionThreadEventType = PromptSuggestionThreadEventRow["type"];

export const PROMPT_SUGGESTION_EVENT_TYPES = [
  "client/turn/requested",
  "item/completed",
  "turn/completed",
  "system/thread/interrupted",
  "system/error",
  "thread/context/cleared",
  "system/operation",
] as const satisfies readonly [
  PromptSuggestionThreadEventType,
  ...PromptSuggestionThreadEventType[],
];

export const DEFAULT_MAX_USER_CHARS = 1_500;
export const DEFAULT_MAX_ASSISTANT_CHARS = 2_500;
const ASSISTANT_HEAD_CHARS = 500;

export interface PromptSuggestionTranscript {
  readonly turnKey: string;
  readonly lastUserMessage: string;
  readonly lastAssistantReply: string;
}

export interface ExtractTranscriptOptions {
  readonly fallbackAssistantText?: string | null;
  readonly maxUserChars?: number;
  readonly maxAssistantChars?: number;
}

function isContextClear(row: PromptSuggestionThreadEventRow): boolean {
  if (row.type === "thread/context/cleared") return true;
  if (row.type === "system/operation") {
    return row.data.operation === "context_clear" && row.data.status === "completed";
  }
  return false;
}

function isDisqualifyingTailEvent(row: PromptSuggestionThreadEventRow): boolean {
  return (
    row.type === "system/thread/interrupted" ||
    row.type === "system/error" ||
    row.type === "client/turn/requested"
  );
}

function joinTextBlocks(
  blocks: readonly { readonly type: string; readonly text?: string }[],
): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof block.text === "string") {
      const trimmed = block.text.trim();
      if (trimmed.length > 0) parts.push(trimmed);
    }
  }
  return parts.join("\n").trim();
}

export function truncateHead(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  if (maxChars <= 1) return trimmed.slice(0, Math.max(0, maxChars));
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Keeps the opening context plus the tail where action items and next steps usually land. */
export function truncateHeadTail(
  text: string,
  maxChars: number,
  headChars = ASSISTANT_HEAD_CHARS,
): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const separator = "\n…\n";
  if (maxChars <= separator.length + 10) {
    return truncateHead(trimmed, maxChars);
  }
  const effectiveHead = Math.min(headChars, Math.floor((maxChars - separator.length) / 3));
  const tailChars = maxChars - separator.length - effectiveHead;
  const head = trimmed.slice(0, effectiveHead).trimEnd();
  const tail = trimmed.slice(trimmed.length - tailChars).trimStart();
  return `${head}${separator}${tail}`;
}

function sliceSinceContextClear(
  eventsDesc: readonly PromptSuggestionThreadEventRow[],
): PromptSuggestionThreadEventRow[] {
  const active: PromptSuggestionThreadEventRow[] = [];
  for (const row of eventsDesc) {
    if (isContextClear(row)) break;
    active.push(row);
  }
  return active;
}

/** Returns the latest completed turn's seq when at least 2 turns completed and nothing newer aborted/started. */
function findEligibleCompletedSeq(
  activeEvents: readonly PromptSuggestionThreadEventRow[],
): number | null {
  let latestCompletedSeq: number | null = null;
  let completedTurnCount = 0;

  for (const row of activeEvents) {
    if (row.type === "turn/completed") {
      if (latestCompletedSeq === null) {
        if (row.data.status !== "completed") return null;
        latestCompletedSeq = row.seq;
      }
      if (row.data.status === "completed") completedTurnCount += 1;
      continue;
    }
    if (latestCompletedSeq === null && isDisqualifyingTailEvent(row)) {
      return null;
    }
  }

  return latestCompletedSeq !== null && completedTurnCount >= 2 ? latestCompletedSeq : null;
}

function extractUserTextFromRow(row: PromptSuggestionThreadEventRow): {
  readonly kind: "item" | "request";
  readonly text: string;
} | null {
  if (row.type === "item/completed") {
    const item = row.data.item;
    if (item.parentToolCallId !== undefined || item.type !== "userMessage") return null;
    const text = joinTextBlocks(item.content);
    return text.length > 0 ? { kind: "item", text } : null;
  }
  if (row.type === "client/turn/requested") {
    const text = joinTextBlocks(row.data.input);
    return text.length > 0 ? { kind: "request", text } : null;
  }
  return null;
}

function extractAgentTextFromRow(row: PromptSuggestionThreadEventRow): string | null {
  if (row.type !== "item/completed") return null;
  const item = row.data.item;
  if (item.parentToolCallId !== undefined || item.type !== "agentMessage") return null;
  const text = item.text.trim();
  return text.length > 0 ? text : null;
}

function extractLatestTurnMessages(
  activeEvents: readonly PromptSuggestionThreadEventRow[],
  latestCompletedSeq: number,
): { readonly userMessage: string; readonly assistantReply: string } {
  const candidates = activeEvents.filter((row) => row.seq <= latestCompletedSeq);
  let lastUserMessage = "";
  let fallbackRequestedUserMessage = "";
  let lastAssistantReply = "";
  let sawLatestUserBoundary = false;

  for (const row of candidates) {
    if (!sawLatestUserBoundary && lastAssistantReply.length === 0) {
      lastAssistantReply = extractAgentTextFromRow(row) ?? "";
    }

    const userText = extractUserTextFromRow(row);
    if (userText !== null) {
      if (userText.kind === "item" && lastUserMessage.length === 0) {
        lastUserMessage = userText.text;
      } else if (userText.kind === "request" && fallbackRequestedUserMessage.length === 0) {
        fallbackRequestedUserMessage = userText.text;
      }
      sawLatestUserBoundary = true;
    }

    if (lastUserMessage.length > 0 && lastAssistantReply.length > 0) break;
  }

  return {
    userMessage: lastUserMessage.length > 0 ? lastUserMessage : fallbackRequestedUserMessage,
    assistantReply: lastAssistantReply,
  };
}

/**
 * Inspects a thread's recent events (ordered newest-first, `order: "desc"`) and returns the
 * bounded transcript tail for the latest completed turn, or null when the thread is ineligible:
 * - first turn (fewer than 2 completed turns since the last context clear)
 * - latest turn failed, was stopped/interrupted, or has a newer turn already requested
 * - missing user or assistant text
 */
export function extractPromptSuggestionTranscript(
  eventsDesc: readonly PromptSuggestionThreadEventRow[],
  options: ExtractTranscriptOptions = {},
): PromptSuggestionTranscript | null {
  const activeEvents = sliceSinceContextClear(eventsDesc);
  const latestCompletedSeq = findEligibleCompletedSeq(activeEvents);
  if (latestCompletedSeq === null) return null;

  const extracted = extractLatestTurnMessages(activeEvents, latestCompletedSeq);
  const resolvedAssistant =
    extracted.assistantReply.length > 0
      ? extracted.assistantReply
      : (options.fallbackAssistantText?.trim() ?? "");

  if (extracted.userMessage.length === 0 || resolvedAssistant.length === 0) {
    return null;
  }

  const maxUserChars = options.maxUserChars ?? DEFAULT_MAX_USER_CHARS;
  const maxAssistantChars = options.maxAssistantChars ?? DEFAULT_MAX_ASSISTANT_CHARS;

  return {
    turnKey: String(latestCompletedSeq),
    lastUserMessage: truncateHead(extracted.userMessage, maxUserChars),
    lastAssistantReply: truncateHeadTail(resolvedAssistant, maxAssistantChars),
  };
}
