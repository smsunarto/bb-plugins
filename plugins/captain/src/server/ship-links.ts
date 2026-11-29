/**
 * One-time Captain message resolution for ship asks on `thread.idle`.
 *
 * When a live Captain transitions to `idle` while one or more open ship asks
 * have no persisted `messageSeq`, scans the Captain thread's events backward
 * until `min(ask.askedAt)` (bounded to `MAX_EVENT_PAGES`), filters strictly to
 * top-level, non-suppressed, turn-terminal `agentMessage` items, and persists
 * the earliest matching `seq` once per ask. After persistence, the ask never
 * rescans and future `thread.idle` events ignore it.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Ask, Store } from "./store.ts";

const EVENT_PAGE_LIMIT = "100";
const MAX_EVENT_PAGES = 5;

export type RawThreadEvent = {
  type?: unknown;
  seq?: unknown;
  createdAt?: unknown;
  parentToolCallId?: unknown;
  data?: unknown;
};

export type TerminalAgentMessage = {
  seq: number;
  createdAt: number;
  text: string;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/**
 * Matches a Captain assistant message that presents an ask by naming its task
 * key (e.g. `BBP-185`) or ask id (e.g. `a7`) on non-alphanumeric word
 * boundaries, avoiding substring false positives like `a1` inside `a10`.
 */
export function matchesAskMessage(
  text: string,
  target: { askId: string; taskKey: string | null },
): boolean {
  if (target.taskKey !== null && target.taskKey.trim() !== "") {
    const keyRe = new RegExp(
      `(?<![A-Za-z0-9-])${escapeRegExp(target.taskKey.trim())}(?![A-Za-z0-9-])`,
      "iu",
    );
    if (keyRe.test(text)) return true;
  }
  const idRe = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(target.askId)}(?![A-Za-z0-9_])`, "iu");
  return idRe.test(text);
}

type EventDataShape = {
  parentToolCallId?: unknown;
  item?: {
    type?: unknown;
    text?: unknown;
    parentToolCallId?: unknown;
    presentation?: { suppress?: unknown };
  };
};

function hasParentToolCall(row: RawThreadEvent, data: EventDataShape | undefined): boolean {
  return (
    (typeof row.parentToolCallId === "string" && row.parentToolCallId !== "") ||
    (typeof data?.parentToolCallId === "string" && data.parentToolCallId !== "") ||
    (typeof data?.item?.parentToolCallId === "string" && data.item.parentToolCallId !== "")
  );
}

function extractVisibleAgentMessage(
  row: RawThreadEvent & { seq: number },
  item: EventDataShape["item"],
): TerminalAgentMessage | null {
  if (item?.type !== "agentMessage" || item.presentation?.suppress === true) return null;
  if (typeof row.createdAt !== "number") return null;
  if (typeof item.text !== "string" || item.text.trim() === "") return null;
  return { seq: row.seq, createdAt: row.createdAt, text: item.text };
}

function isSequencedEvent(row: RawThreadEvent): row is RawThreadEvent & { seq: number } {
  return typeof row.seq === "number" && Number.isInteger(row.seq) && row.seq >= 0;
}

/**
 * Extracts visible, top-level, turn-terminal `agentMessage` events from a slice
 * of thread events (`item/completed`, `turn/started`, `turn/completed`).
 *
 * Excludes:
 * - subagent / delegated items (`parentToolCallId != null`)
 * - suppressed messages (`item.presentation.suppress === true`)
 * - mid-turn assistant messages followed by another top-level item before `turn/completed`
 */
export function extractTurnTerminalAgentMessages(
  rows: readonly RawThreadEvent[],
): TerminalAgentMessage[] {
  const ordered = rows.filter(isSequencedEvent).sort((a, b) => a.seq - b.seq);
  const terminal: TerminalAgentMessage[] = [];
  let pending: TerminalAgentMessage | null = null;

  for (const row of ordered) {
    const data = row.data as EventDataShape | undefined;
    if (hasParentToolCall(row, data)) continue;

    if (row.type === "turn/started") {
      pending = null;
    } else if (row.type === "turn/completed") {
      if (pending !== null) terminal.push(pending);
      pending = null;
    } else if (row.type === "item/completed") {
      // A visible agentMessage becomes the candidate; suppressed messages are ignored;
      // any other top-level item (tool call, userMessage, delegation) clears a mid-turn candidate.
      const item = data?.item;
      if (item?.type === "agentMessage") {
        const visible = extractVisibleAgentMessage(row, item);
        if (visible !== null) pending = visible;
      } else {
        pending = null;
      }
    }
  }

  if (pending !== null) terminal.push(pending);
  return terminal;
}

function collectPageEvents(
  rows: readonly RawThreadEvent[],
  minAskedAt: number,
  collected: RawThreadEvent[],
): { reachedBeforeAsk: boolean; lowestSeq: number | null } {
  let reachedBeforeAsk = false;
  let lowestSeq: number | null = null;
  for (const row of rows) {
    if (typeof row.seq === "number") {
      lowestSeq = lowestSeq === null ? row.seq : Math.min(lowestSeq, row.seq);
    }
    if (typeof row.createdAt === "number" && row.createdAt < minAskedAt) {
      reachedBeforeAsk = true;
      continue;
    }
    collected.push(row);
  }
  return { reachedBeforeAsk, lowestSeq };
}

async function scanRecentCaptainEvents(
  bb: Pick<BbPluginApi, "sdk">,
  captainId: string,
  minAskedAt: number,
  signal?: AbortSignal,
): Promise<RawThreadEvent[] | null> {
  const collected: RawThreadEvent[] = [];
  let beforeSeq: string | undefined;
  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    let rows: readonly RawThreadEvent[];
    try {
      rows = await bb.sdk.threads.events.list({
        threadId: captainId,
        types: ["item/completed", "turn/completed", "turn/started"],
        order: "desc",
        limit: EVENT_PAGE_LIMIT,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        signal,
      });
    } catch {
      return null;
    }
    if (rows.length === 0) break;
    const { reachedBeforeAsk, lowestSeq } = collectPageEvents(rows, minAskedAt, collected);
    const exhausted =
      reachedBeforeAsk ||
      rows.length < Number(EVENT_PAGE_LIMIT) ||
      lowestSeq === null ||
      lowestSeq <= 0;
    if (exhausted) break;
    beforeSeq = String(lowestSeq);
  }
  return collected;
}

/**
 * Resolves and persists `messageSeq` once for every open, unlinked ship ask of
 * `captainId` whose presenting turn-terminal message has appeared since `askedAt`.
 * Returns the ask ids newly persisted by this pass.
 */
export async function resolveAndPersistShipAskMessages(
  bb: Pick<BbPluginApi, "sdk">,
  store: Pick<Store, "setAskMessageSeqOnce">,
  captainId: string,
  asks: readonly Pick<Ask, "id" | "taskKey" | "askedAt" | "messageSeq">[],
  signal?: AbortSignal,
): Promise<string[]> {
  const unlinked = asks.filter((ask) => ask.messageSeq === null);
  if (unlinked.length === 0) return [];

  const minAskedAt = Math.min(...unlinked.map((ask) => ask.askedAt));
  const rawEvents = await scanRecentCaptainEvents(bb, captainId, minAskedAt, signal);
  if (rawEvents === null || rawEvents.length === 0) return [];

  const messages = extractTurnTerminalAgentMessages(rawEvents);
  if (messages.length === 0) return [];

  const persisted: string[] = [];
  for (const ask of unlinked) {
    const match = messages.find(
      (message) =>
        message.createdAt >= ask.askedAt &&
        matchesAskMessage(message.text, { askId: ask.id, taskKey: ask.taskKey }),
    );
    if (match !== undefined && store.setAskMessageSeqOnce(ask.id, match.seq)) {
      persisted.push(ask.id);
    }
  }
  return persisted;
}
