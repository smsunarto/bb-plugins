/**
 * One-time Captain message resolution for ship asks on `thread.idle`.
 *
 * When a live Captain transitions to `idle` while one or more open ship asks
 * have `messageSeq === null`, reads BB's rendered thread timeline via
 * `bb.sdk.threads.timeline` — the same top-level visible rows `#msg=<seq>`
 * navigates against — and checks only the first completed Captain turn at or
 * after `ask.askedAt`.
 *
 * - If no completed Captain turn has finished at/after `ask.askedAt` (e.g. a
 *   turn failed, was interrupted, or is still pending), leaves `messageSeq`
 *   null and waits for the next idle.
 * - If that first completed turn's visible terminal assistant message names the
 *   task key or ask id, persists its `messageSeq` once.
 * - Otherwise (or if the ask predates the timeline window), persists
 *   `MESSAGE_SEQ_NONE` (`-1`) so the ask permanently uses the task-page
 *   fallback and is never rescanned or relinked to a later unrelated turn.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { MESSAGE_SEQ_NONE, type Ask, type Store } from "./store.ts";

export type TimelineRowLike = {
  id: string;
  kind: string;
  turnId: string | null;
  sourceSeqStart: number;
  sourceSeqEnd: number;
  startedAt: number;
  createdAt: number;
};

export type TimelineSnapshotLike = {
  rows: readonly TimelineRowLike[];
  timelinePage?: {
    olderCursor: { anchorId: string; anchorSeq: number } | null;
  };
  activeThinking?: unknown;
  activeWorkflows?: readonly { turnId?: string | null }[];
  activeBackgroundCommands?: readonly { turnId?: string | null }[];
};

export type TimelineTerminalMessage = {
  seq: number;
  createdAt: number;
  text: string;
};

export type CompletedTimelineTurn = {
  turnId: string;
  startedAt: number;
  completedAt: number;
  terminalMessage: TimelineTerminalMessage | null;
};

export type ShipAskPersistResult = {
  /** Ask ids newly linked to a visible Captain message (`messageSeq >= 0`). */
  linked: string[];
  /** Ask ids permanently marked `MESSAGE_SEQ_NONE` (`-1`, task-page fallback). */
  markedNone: string[];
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

/** Whether a timeline row is marked suppressed by presentation metadata. */
export function isSuppressedTimelineRow(row: TimelineRowLike): boolean {
  const presentation = (row as { presentation?: { suppress?: unknown } | null }).presentation;
  return presentation?.suppress === true;
}

/** Whether a timeline row belongs to a delegated subagent (`parentToolCallId`). */
export function isSubagentTimelineRow(row: TimelineRowLike): boolean {
  const parentToolCallId = (row as { parentToolCallId?: unknown }).parentToolCallId;
  return typeof parentToolCallId === "string" && parentToolCallId !== "";
}

type TurnAccumulator = {
  turnId: string;
  hasAgentActivity: boolean;
  hasSummaryTurnRow: boolean;
  status: "completed" | "error" | "interrupted" | "pending";
  startedAt: number;
  completedAt: number | null;
  latestCreatedAt: number;
  terminalMessage: TimelineTerminalMessage | null;
};

function nonCompletedStatus(status: unknown): "error" | "interrupted" | "pending" {
  if (status === "error") return "error";
  if (status === "interrupted") return "interrupted";
  return "pending";
}

function asVisibleAssistantMessage(row: TimelineRowLike): TimelineTerminalMessage | null {
  const record = row as { role?: unknown; messageSeq?: unknown; text?: unknown };
  if (record.role !== "assistant") return null;
  if (
    typeof record.messageSeq !== "number" ||
    !Number.isInteger(record.messageSeq) ||
    record.messageSeq < 0
  ) {
    return null;
  }
  if (typeof record.text !== "string" || record.text.trim() === "") return null;
  return { seq: record.messageSeq, createdAt: row.createdAt, text: record.text };
}

type RowRecord = {
  role?: unknown;
  status?: unknown;
  completedAt?: unknown;
  systemKind?: unknown;
  operationKind?: unknown;
};

function applyTurnSummaryRow(group: TurnAccumulator, record: RowRecord): void {
  group.hasAgentActivity = true;
  group.hasSummaryTurnRow = true;
  if (record.status !== "completed" || typeof record.completedAt !== "number") {
    group.status = nonCompletedStatus(record.status);
    return;
  }
  group.completedAt =
    group.completedAt === null
      ? record.completedAt
      : Math.max(group.completedAt, record.completedAt);
}

function applySystemRow(group: TurnAccumulator, record: RowRecord): void {
  if (record.systemKind === "error" || record.status === "error") {
    group.hasAgentActivity = true;
    group.status = "error";
    return;
  }
  const interrupted =
    record.status === "interrupted" ||
    (record.systemKind === "operation" && record.operationKind === "thread-interrupted");
  if (interrupted) {
    group.hasAgentActivity = true;
    group.status = "interrupted";
    return;
  }
  if (record.status === "pending") {
    group.hasAgentActivity = true;
    group.status = "pending";
  }
  // Trailing reasoning / informational system rows keep `terminalMessage` intact.
}

function applyRowToTurn(group: TurnAccumulator, row: TimelineRowLike): void {
  const record = row as RowRecord;
  if (row.kind === "conversation" && record.role === "user") return;

  group.startedAt = Math.min(group.startedAt, row.startedAt);
  group.latestCreatedAt = Math.max(group.latestCreatedAt, row.createdAt);

  if (row.kind === "turn") {
    applyTurnSummaryRow(group, record);
    return;
  }
  if (row.kind === "work") {
    group.hasAgentActivity = true;
    // Only turn and system rows decide turn failure/interruption; a work row
    // marks the turn pending only while it is still running.
    if (record.status === "pending" && group.status === "completed") group.status = "pending";
    // Any non-suppressed work row after an assistant message means the earlier
    // flat-mode message was mid-turn narration, not the turn's terminal reply.
    group.terminalMessage = null;
    return;
  }
  if (row.kind === "system") {
    applySystemRow(group, record);
    return;
  }
  if (row.kind === "conversation") {
    const message = asVisibleAssistantMessage(row);
    if (message !== null) {
      group.hasAgentActivity = true;
      group.terminalMessage = message;
    }
  }
}

function collectActiveTurnIds(timeline: TimelineSnapshotLike): Set<string> {
  const activeTurnIds = new Set<string>();
  const active = [
    ...(timeline.activeWorkflows ?? []),
    ...(timeline.activeBackgroundCommands ?? []),
  ];
  for (const item of active) {
    if (typeof item.turnId === "string" && item.turnId !== "") {
      activeTurnIds.add(item.turnId);
    }
  }
  return activeTurnIds;
}

function createTurnAccumulator(turnId: string): TurnAccumulator {
  return {
    turnId,
    hasAgentActivity: false,
    hasSummaryTurnRow: false,
    status: "completed",
    startedAt: Number.POSITIVE_INFINITY,
    completedAt: null,
    latestCreatedAt: Number.NEGATIVE_INFINITY,
    terminalMessage: null,
  };
}

function toStandaloneTurn(row: TimelineRowLike): TurnAccumulator | null {
  if (row.kind !== "conversation") return null;
  const message = asVisibleAssistantMessage(row);
  if (message === null) return null;
  return {
    turnId: row.id,
    hasAgentActivity: true,
    hasSummaryTurnRow: false,
    status: "completed",
    startedAt: row.startedAt,
    completedAt: row.createdAt,
    latestCreatedAt: row.createdAt,
    terminalMessage: message,
  };
}

/** A top-level Captain turn with how it ended; `pending` while it still runs. */
export type TimelineTurn = CompletedTimelineTurn & {
  status: "completed" | "error" | "interrupted" | "pending";
};

/**
 * Extracts top-level Captain turns with agent activity in chronological order
 * from BB's rendered timeline (`bb.sdk.threads.timeline`), each with its
 * status. `completedAt` is when a finished turn ended, or its latest row so far.
 *
 * Only top-level rows are inspected (nested `children` / `childRows` are never
 * traversed), and subagent and suppressed rows are filtered out.
 */
export function extractTimelineTurns(timeline: TimelineSnapshotLike): TimelineTurn[] {
  const ordered = timeline.rows
    .map((row, index) => ({ row, index }))
    .sort(
      (left, right) =>
        left.row.sourceSeqStart - right.row.sourceSeqStart || left.index - right.index,
    );

  const groups: TurnAccumulator[] = [];
  const byTurnId = new Map<string, TurnAccumulator>();

  for (const { row } of ordered) {
    if (isSubagentTimelineRow(row) || isSuppressedTimelineRow(row)) continue;
    if (row.turnId === null || row.turnId === "") {
      const standalone = toStandaloneTurn(row);
      if (standalone !== null) groups.push(standalone);
      continue;
    }
    let group = byTurnId.get(row.turnId);
    if (group === undefined) {
      group = createTurnAccumulator(row.turnId);
      byTurnId.set(row.turnId, group);
      groups.push(group);
    }
    applyRowToTurn(group, row);
  }

  if (timeline.activeThinking != null) {
    const last = groups.at(-1);
    if (last !== undefined && !last.hasSummaryTurnRow) last.status = "pending";
  }
  const activeTurnIds = collectActiveTurnIds(timeline);
  return groups.flatMap((group): TimelineTurn[] => {
    if (!group.hasAgentActivity) return [];
    const completedAt = group.completedAt ?? group.latestCreatedAt;
    if (!Number.isFinite(completedAt) || !Number.isFinite(group.startedAt)) return [];
    return [
      {
        turnId: group.turnId,
        status: activeTurnIds.has(group.turnId) ? "pending" : group.status,
        startedAt: group.startedAt,
        completedAt,
        terminalMessage: group.terminalMessage,
      },
    ];
  });
}

/**
 * Extracts completed top-level Captain turns in chronological order from BB's
 * rendered timeline (`bb.sdk.threads.timeline`).
 *
 * Only top-level rows are inspected (nested `children` / `childRows` are never
 * traversed), subagent and suppressed rows are filtered out, and turns whose
 * status is `"error"`, `"interrupted"`, or `"pending"` are excluded.
 */
export function extractCompletedTimelineTurns(
  timeline: TimelineSnapshotLike,
  turns: readonly TimelineTurn[] = extractTimelineTurns(timeline),
): CompletedTimelineTurn[] {
  return turns.flatMap(({ status, ...turn }) => (status === "completed" ? [turn] : []));
}

/**
 * Decides the `message_seq` to persist for one unlinked ship ask against BB's
 * rendered timeline:
 * - `number >= 0`: first completed turn at/after `askedAt` matched the task/ask.
 * - `MESSAGE_SEQ_NONE` (`-1`): first completed turn did not match, or the ask
 *   predates the current timeline window — permanently use the task fallback.
 * - `null`: no completed Captain turn has finished at/after `askedAt` yet
 *   (e.g. a failed/interrupted/pending turn) — wait for the next idle.
 */
export function resolveShipAskMessageFromTimeline(
  timeline: TimelineSnapshotLike,
  ask: Pick<Ask, "id" | "taskKey" | "askedAt">,
  completedTurns: readonly CompletedTimelineTurn[] = extractCompletedTimelineTurns(timeline),
): number | null {
  if (timeline.timelinePage?.olderCursor != null && timeline.rows.length > 0) {
    let earliestRowAt = Number.POSITIVE_INFINITY;
    for (const row of timeline.rows) {
      earliestRowAt = Math.min(earliestRowAt, row.startedAt, row.createdAt);
    }
    if (earliestRowAt > ask.askedAt) return MESSAGE_SEQ_NONE;
  }

  const firstTurn = completedTurns.find((turn) => turn.completedAt >= ask.askedAt);
  if (firstTurn === undefined) return null;

  const message = firstTurn.terminalMessage;
  if (
    message !== null &&
    message.createdAt >= ask.askedAt &&
    matchesAskMessage(message.text, { askId: ask.id, taskKey: ask.taskKey })
  ) {
    return message.seq;
  }
  return MESSAGE_SEQ_NONE;
}

/**
 * Resolves and persists `messageSeq` (or `MESSAGE_SEQ_NONE`) once for every
 * open, unlinked ship ask of `captainId` using `bb.sdk.threads.timeline`.
 */
export async function resolveAndPersistShipAskMessages(
  bb: Pick<BbPluginApi, "sdk">,
  store: Pick<Store, "setAskMessageSeqOnce">,
  captainId: string,
  asks: readonly Pick<Ask, "id" | "taskKey" | "askedAt" | "messageSeq">[],
  signal?: AbortSignal,
): Promise<ShipAskPersistResult> {
  const unlinked = asks.filter((ask) => ask.messageSeq === null);
  const isAborted = () => signal?.aborted === true;
  if (unlinked.length === 0 || isAborted()) {
    return { linked: [], markedNone: [] };
  }

  let timeline: TimelineSnapshotLike;
  try {
    timeline = await bb.sdk.threads.timeline({
      threadId: captainId,
      includeNestedRows: "false",
      signal,
    });
  } catch {
    return { linked: [], markedNone: [] };
  }
  if (isAborted()) return { linked: [], markedNone: [] };

  const completedTurns = extractCompletedTimelineTurns(timeline);
  const linked: string[] = [];
  const markedNone: string[] = [];
  for (const ask of unlinked) {
    const resolved = resolveShipAskMessageFromTimeline(timeline, ask, completedTurns);
    if (resolved === null) continue;
    if (store.setAskMessageSeqOnce(ask.id, resolved)) {
      if (resolved >= 0) linked.push(ask.id);
      else markedNone.push(ask.id);
    }
  }
  return { linked, markedNone };
}
