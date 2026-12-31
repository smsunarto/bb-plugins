import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { T3_COMPOSER_PLUGIN_ID } from "../../contract/inline-prompts";

export type PromptSuggestionThreadEventRow = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["events"]["list"]>
>[number];
export type PromptSuggestionThreadEventType = PromptSuggestionThreadEventRow["type"];

type ClientTurnRequestedData = Extract<
  PromptSuggestionThreadEventRow,
  { type: "client/turn/requested" }
>["data"];

/**
 * Lightweight lifecycle/request event types only — deliberately excludes `item/completed` so
 * tool-heavy turns (>100 tool calls) never push turn boundaries or user input out of the window.
 */
export const PROMPT_SUGGESTION_EVENT_TYPES = [
  "client/turn/requested",
  "client/turn/rejected",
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
export const DEFAULT_EVENTS_PAGE_SIZE = 20;
export const DEFAULT_MAX_EVENT_PAGES = 5;
const ASSISTANT_HEAD_CHARS = 500;

export interface PromptSuggestionTurn {
  readonly turnKey: string;
  readonly lastUserMessage: string;
}

export interface PromptSuggestionTranscript extends PromptSuggestionTurn {
  readonly lastAssistantReply: string;
}

export type TurnInspectionResult =
  | { readonly status: "ready"; readonly turn: PromptSuggestionTurn }
  | { readonly status: "ineligible" }
  | { readonly status: "need_more" };

export interface FetchPromptSuggestionTurnOptions {
  readonly pageSize?: number;
  readonly maxPages?: number;
  readonly maxUserChars?: number;
  readonly signal?: AbortSignal;
}

export type ListThreadEvents = (args: {
  readonly threadId: string;
  readonly types: typeof PROMPT_SUGGESTION_EVENT_TYPES;
  readonly order: "desc";
  readonly limit: string;
  readonly beforeSeq?: string;
  readonly signal?: AbortSignal;
}) => Promise<readonly PromptSuggestionThreadEventRow[]>;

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

/** This plugin only starts threads with what the user typed, so its own ID still means the user. */
export function isFromAnotherPlugin(originPluginId: string | null | undefined): boolean {
  return Boolean(originPluginId) && originPluginId !== T3_COMPOSER_PLUGIN_ID;
}

function isNonUserTurnRequest(data: ClientTurnRequestedData): boolean {
  if (data.initiator !== "user") return true;
  if (isFromAnotherPlugin(data.originPluginId)) return true;
  if (typeof data.senderThreadId === "string" && data.senderThreadId.length > 0) return true;
  // BB tags ordinary user turns with `systemMessageKind: "unlabeled"`; only labeled system
  // notices (or non-user initiators above) mark non-user messages.
  return data.systemMessageKind !== undefined && data.systemMessageKind !== "unlabeled";
}

function joinTextBlocks(
  blocks: readonly {
    readonly type: string;
    readonly text?: string;
    readonly visibility?: string;
  }[],
): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (
      block.type === "text" &&
      block.visibility !== "agent-only" &&
      typeof block.text === "string"
    ) {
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

function sliceSinceContextClear(eventsDesc: readonly PromptSuggestionThreadEventRow[]): {
  readonly rows: PromptSuggestionThreadEventRow[];
  readonly sawContextClear: boolean;
} {
  const rows: PromptSuggestionThreadEventRow[] = [];
  for (const row of eventsDesc) {
    if (isContextClear(row)) return { rows, sawContextClear: true };
    rows.push(row);
  }
  return { rows, sawContextClear: false };
}

function findLatestCompletedTurn(
  activeEvents: readonly PromptSuggestionThreadEventRow[],
):
  | { readonly status: "found"; readonly index: number; readonly seq: number }
  | { readonly status: "ineligible" }
  | { readonly status: "need_more" } {
  for (let index = 0; index < activeEvents.length; index += 1) {
    const row = activeEvents[index]!;
    if (row.type === "turn/completed") {
      if (row.data.status !== "completed") return { status: "ineligible" };
      return { status: "found", index, seq: row.seq };
    }
    if (isDisqualifyingTailEvent(row)) {
      return { status: "ineligible" };
    }
  }
  return { status: "need_more" };
}

function isBbRetryRequest(data: ClientTurnRequestedData): boolean {
  if (data.initiator !== "system") return false;
  if (typeof data.retryOfRequestId !== "string" || data.retryOfRequestId.length === 0) {
    return false;
  }
  if (typeof data.originPluginId === "string" && data.originPluginId.length > 0) return false;
  if (typeof data.senderThreadId === "string" && data.senderThreadId.length > 0) return false;
  return data.systemMessageKind === undefined || data.systemMessageKind === "unlabeled";
}

/**
 * Walks `retryOfRequestId` back to the originating turn request so BB auto-retries (which carry
 * `initiator: "system"` and `senderThreadId: null`) inherit the true author: retried user turns
 * stay eligible while retried agent/plugin/system turns stay excluded.
 */
function resolveOriginatingRequest(
  request: ClientTurnRequestedData,
  requestsById: ReadonlyMap<string, ClientTurnRequestedData>,
):
  | { readonly status: "resolved"; readonly root: ClientTurnRequestedData }
  | { readonly status: "missing_parent" } {
  let current = request;
  const visited = new Set<string>([current.requestId]);
  while (isBbRetryRequest(current)) {
    const parent = requestsById.get(current.retryOfRequestId!);
    if (!parent) return { status: "missing_parent" };
    if (visited.has(parent.requestId)) break;
    visited.add(parent.requestId);
    current = parent;
  }
  return { status: "resolved", root: current };
}

function isImageFallbackBoundary(row: PromptSuggestionThreadEventRow): boolean {
  return (
    row.type === "client/turn/rejected" ||
    row.type === "system/error" ||
    row.type === "system/thread/interrupted"
  );
}

function scanPriorEvents(olderEvents: readonly PromptSuggestionThreadEventRow[]): {
  readonly latestTurnRequests: readonly ClientTurnRequestedData[];
  readonly requestsById: Map<string, ClientTurnRequestedData>;
  readonly hasPriorCompletedTurn: boolean;
  readonly inLatestTurn: boolean;
  readonly crossedWithoutRequest: boolean;
} {
  let inLatestTurn = true;
  const latestTurnRequests: ClientTurnRequestedData[] = [];
  let hasPriorCompletedTurn = false;
  let crossedWithoutRequest = false;
  const requestsById = new Map<string, ClientTurnRequestedData>();

  for (const row of olderEvents) {
    if (row.type === "client/turn/requested") {
      if (row.data.requestId) requestsById.set(row.data.requestId, row.data);
      if (inLatestTurn) latestTurnRequests.push(row.data);
    } else if (isImageFallbackBoundary(row)) {
      inLatestTurn = inLatestTurn && latestTurnRequests.length === 0;
    } else if (row.type === "turn/completed") {
      crossedWithoutRequest ||= inLatestTurn && latestTurnRequests.length === 0;
      inLatestTurn = false;
      hasPriorCompletedTurn ||= row.data.status === "completed";
    }
  }

  return {
    latestTurnRequests,
    requestsById,
    hasPriorCompletedTurn,
    inLatestTurn,
    crossedWithoutRequest,
  };
}

function requestUserText(
  request: ClientTurnRequestedData,
  originRoot: ClientTurnRequestedData,
): string {
  return isBbRetryRequest(request)
    ? joinTextBlocks(originRoot.input)
    : joinTextBlocks(request.input);
}

function resolveLatestTurnUserText(
  latestTurnRequests: readonly ClientTurnRequestedData[],
  requestsById: ReadonlyMap<string, ClientTurnRequestedData>,
):
  | { readonly status: "found"; readonly text: string }
  | { readonly status: "empty" }
  | { readonly status: "ineligible" }
  | { readonly status: "missing_parent" } {
  const newestRequest = latestTurnRequests[0];
  if (!newestRequest) return { status: "empty" };

  const newestOrigin = resolveOriginatingRequest(newestRequest, requestsById);
  if (newestOrigin.status === "missing_parent") return { status: "missing_parent" };
  if (isNonUserTurnRequest(newestOrigin.root)) return { status: "ineligible" };

  const newestText = requestUserText(newestRequest, newestOrigin.root);
  if (newestText.length > 0) return { status: "found", text: newestText };

  // Image-only user steer: fall back to the newest earlier user request in the same turn with text.
  for (let index = 1; index < latestTurnRequests.length; index += 1) {
    const candidate = latestTurnRequests[index]!;
    const origin = resolveOriginatingRequest(candidate, requestsById);
    if (origin.status === "missing_parent") return { status: "missing_parent" };
    if (isNonUserTurnRequest(origin.root)) continue;
    const candidateText = requestUserText(candidate, origin.root);
    if (candidateText.length > 0) return { status: "found", text: candidateText };
  }
  return { status: "empty" };
}

/**
 * Inspects descending lightweight thread events (`order: "desc"`). Returns:
 * - `ready`: at least 2 completed turns since context clear, latest turn succeeded with no newer
 *   request/error/interruption, and the latest turn's originating author is the user with text.
 * - `ineligible`: definitely cannot suggest (failed/interrupted tail, context clear with <2 turns,
 *   non-user originating request, or latest turn has no user text).
 * - `need_more`: still need older events via `beforeSeq` to confirm a second completed turn, the
 *   latest turn's `client/turn/requested` row, or the original request behind `retryOfRequestId`.
 */
export function inspectPromptSuggestionTurn(
  eventsDesc: readonly PromptSuggestionThreadEventRow[],
  options: { readonly maxUserChars?: number } = {},
): TurnInspectionResult {
  const maxUserChars = options.maxUserChars ?? DEFAULT_MAX_USER_CHARS;
  const { rows, sawContextClear } = sliceSinceContextClear(eventsDesc);
  const unresolved: TurnInspectionResult = sawContextClear
    ? { status: "ineligible" }
    : { status: "need_more" };

  const latest = findLatestCompletedTurn(rows);
  if (latest.status === "ineligible") return { status: "ineligible" };
  if (latest.status === "need_more") return unresolved;

  const prior = scanPriorEvents(rows.slice(latest.index + 1));
  if (prior.crossedWithoutRequest) return { status: "ineligible" };
  if (prior.latestTurnRequests.length === 0) return unresolved;

  const userText = resolveLatestTurnUserText(prior.latestTurnRequests, prior.requestsById);
  if (userText.status === "missing_parent") return unresolved;
  if (userText.status === "ineligible") return { status: "ineligible" };
  if (userText.status === "empty") {
    return prior.inLatestTurn ? unresolved : { status: "ineligible" };
  }
  if (!prior.hasPriorCompletedTurn) return unresolved;

  return {
    status: "ready",
    turn: {
      turnKey: String(latest.seq),
      lastUserMessage: truncateHead(userText.text, maxUserChars),
    },
  };
}

/** Pages backward through lightweight turn events via `beforeSeq` until eligibility is decided. */
export async function fetchPromptSuggestionTurn(
  listEvents: ListThreadEvents,
  threadId: string,
  options: FetchPromptSuggestionTurnOptions = {},
): Promise<PromptSuggestionTurn | null> {
  const pageSize = options.pageSize ?? DEFAULT_EVENTS_PAGE_SIZE;
  const maxPages = options.maxPages ?? DEFAULT_MAX_EVENT_PAGES;
  const collected: PromptSuggestionThreadEventRow[] = [];
  let beforeSeq: string | undefined;

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = await listEvents({
      threadId,
      types: PROMPT_SUGGESTION_EVENT_TYPES,
      order: "desc",
      limit: String(pageSize),
      beforeSeq,
      signal: options.signal,
    });

    if (page.length === 0) break;
    collected.push(...page);

    const inspection = inspectPromptSuggestionTurn(collected, {
      maxUserChars: options.maxUserChars,
    });
    if (inspection.status === "ready") return inspection.turn;
    if (inspection.status === "ineligible") return null;

    if (page.length < pageSize) break;
    const oldest = page[page.length - 1];
    if (oldest === undefined || oldest.seq <= 1) break;
    beforeSeq = String(oldest.seq);
  }

  return null;
}

export function buildPromptSuggestionTranscript(
  turn: PromptSuggestionTurn,
  assistantText: string | null | undefined,
  options: { readonly maxAssistantChars?: number } = {},
): PromptSuggestionTranscript | null {
  const trimmedAssistant = assistantText?.trim() ?? "";
  if (trimmedAssistant.length === 0) return null;
  const maxAssistantChars = options.maxAssistantChars ?? DEFAULT_MAX_ASSISTANT_CHARS;
  return {
    turnKey: turn.turnKey,
    lastUserMessage: turn.lastUserMessage,
    lastAssistantReply: truncateHeadTail(trimmedAssistant, maxAssistantChars),
  };
}
