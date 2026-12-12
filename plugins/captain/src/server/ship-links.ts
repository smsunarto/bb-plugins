/**
 * One-time Captain message resolution for ship asks and banner notes on `thread.idle`.
 */
import { asksTag, notesTag } from "../contract/rpc.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { errorMessage } from "./deadline.ts";
import { resolveNoteMessageFromTimeline } from "./notes.ts";
import { MESSAGE_SEQ_NONE, type Ask } from "./store.ts";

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

export type TimelineTerminalMessage = { seq: number; createdAt: number; text: string };

export type CompletedTimelineTurn = {
  turnId: string;
  startedAt: number;
  completedAt: number;
  terminalMessage: TimelineTerminalMessage | null;
};

export type TimelineTurn = CompletedTimelineTurn & {
  status: "completed" | "error" | "interrupted" | "pending";
};

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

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
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(target.askId)}(?![A-Za-z0-9_])`, "iu").test(
    text,
  );
}

export function isSuppressedTimelineRow(row: TimelineRowLike): boolean {
  return (row as { presentation?: { suppress?: unknown } | null }).presentation?.suppress === true;
}

export function isSubagentTimelineRow(row: TimelineRowLike): boolean {
  const parent = (row as { parentToolCallId?: unknown }).parentToolCallId;
  return typeof parent === "string" && parent !== "";
}

/** Whether `at` predates the earliest row of a paginated timeline window. */
export function predatesTimeline(timeline: TimelineSnapshotLike, at: number): boolean {
  if (timeline.timelinePage?.olderCursor == null || timeline.rows.length === 0) return false;
  let earliest = Number.POSITIVE_INFINITY;
  for (const row of timeline.rows) earliest = Math.min(earliest, row.startedAt, row.createdAt);
  return earliest > at;
}

type TurnAcc = {
  turnId: string;
  hasAgentActivity: boolean;
  hasSummaryTurnRow: boolean;
  status: TimelineTurn["status"];
  startedAt: number;
  completedAt: number | null;
  latestCreatedAt: number;
  terminalMessage: TimelineTerminalMessage | null;
};

type RowRecord = {
  role?: unknown;
  status?: unknown;
  completedAt?: unknown;
  systemKind?: unknown;
  operationKind?: unknown;
  messageSeq?: unknown;
  text?: unknown;
};

function asVisibleAssistantMessage(row: TimelineRowLike): TimelineTerminalMessage | null {
  const rec = row as RowRecord;
  if (
    rec.role !== "assistant" ||
    typeof rec.messageSeq !== "number" ||
    !Number.isInteger(rec.messageSeq) ||
    rec.messageSeq < 0 ||
    typeof rec.text !== "string" ||
    rec.text.trim() === ""
  ) {
    return null;
  }
  return { seq: rec.messageSeq, createdAt: row.createdAt, text: rec.text };
}

function applySystemRow(group: TurnAcc, rec: RowRecord): void {
  const status =
    rec.systemKind === "error" || rec.status === "error"
      ? "error"
      : rec.status === "interrupted" ||
          (rec.systemKind === "operation" && rec.operationKind === "thread-interrupted")
        ? "interrupted"
        : rec.status === "pending"
          ? "pending"
          : null;
  if (status !== null) {
    group.hasAgentActivity = true;
    group.status = status;
  }
}

function applyTurnRow(group: TurnAcc, rec: RowRecord): void {
  group.hasAgentActivity = true;
  group.hasSummaryTurnRow = true;
  if (rec.status !== "completed" || typeof rec.completedAt !== "number") {
    group.status = rec.status === "error" || rec.status === "interrupted" ? rec.status : "pending";
    return;
  }
  group.completedAt =
    group.completedAt === null ? rec.completedAt : Math.max(group.completedAt, rec.completedAt);
}

function applyRowToTurn(group: TurnAcc, row: TimelineRowLike): void {
  const rec = row as RowRecord;
  if (row.kind === "conversation" && rec.role === "user") return;
  group.startedAt = Math.min(group.startedAt, row.startedAt);
  group.latestCreatedAt = Math.max(group.latestCreatedAt, row.createdAt);
  if (row.kind === "turn") return applyTurnRow(group, rec);
  if (row.kind === "work") {
    group.hasAgentActivity = true;
    if (rec.status === "pending" && group.status === "completed") group.status = "pending";
    group.terminalMessage = null;
    return;
  }
  if (row.kind === "system") return applySystemRow(group, rec);
  if (row.kind === "conversation") {
    const message = asVisibleAssistantMessage(row);
    if (message !== null) {
      group.hasAgentActivity = true;
      group.terminalMessage = message;
    }
  }
}

function addRowToGroups(
  row: TimelineRowLike,
  groups: TurnAcc[],
  byTurnId: Map<string, TurnAcc>,
): void {
  if (isSubagentTimelineRow(row) || isSuppressedTimelineRow(row)) return;
  if (row.turnId === null || row.turnId === "") {
    const message = row.kind === "conversation" ? asVisibleAssistantMessage(row) : null;
    if (message !== null) {
      groups.push({
        turnId: row.id,
        hasAgentActivity: true,
        hasSummaryTurnRow: false,
        status: "completed",
        startedAt: row.startedAt,
        completedAt: row.createdAt,
        latestCreatedAt: row.createdAt,
        terminalMessage: message,
      });
    }
    return;
  }
  let group = byTurnId.get(row.turnId);
  if (group === undefined) {
    group = {
      turnId: row.turnId,
      hasAgentActivity: false,
      hasSummaryTurnRow: false,
      status: "completed",
      startedAt: Number.POSITIVE_INFINITY,
      completedAt: null,
      latestCreatedAt: Number.NEGATIVE_INFINITY,
      terminalMessage: null,
    };
    byTurnId.set(row.turnId, group);
    groups.push(group);
  }
  applyRowToTurn(group, row);
}

function toTimelineTurn(group: TurnAcc, activeTurnIds: ReadonlySet<string>): TimelineTurn | null {
  if (!group.hasAgentActivity) return null;
  const completedAt = group.completedAt ?? group.latestCreatedAt;
  if (!Number.isFinite(completedAt) || !Number.isFinite(group.startedAt)) return null;
  return {
    turnId: group.turnId,
    status: activeTurnIds.has(group.turnId) ? "pending" : group.status,
    startedAt: group.startedAt,
    completedAt,
    terminalMessage: group.terminalMessage,
  };
}

export function extractTimelineTurns(timeline: TimelineSnapshotLike): TimelineTurn[] {
  const ordered = timeline.rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => a.row.sourceSeqStart - b.row.sourceSeqStart || a.index - b.index);
  const groups: TurnAcc[] = [];
  const byTurnId = new Map<string, TurnAcc>();
  for (const { row } of ordered) addRowToGroups(row, groups, byTurnId);

  if (timeline.activeThinking != null) {
    const last = groups.at(-1);
    if (last !== undefined && !last.hasSummaryTurnRow) last.status = "pending";
  }
  const activeTurnIds = new Set(
    [...(timeline.activeWorkflows ?? []), ...(timeline.activeBackgroundCommands ?? [])]
      .map((item) => item.turnId)
      .filter((id): id is string => typeof id === "string" && id !== ""),
  );
  return groups
    .map((group) => toTimelineTurn(group, activeTurnIds))
    .filter((turn): turn is TimelineTurn => turn !== null);
}

export function extractCompletedTimelineTurns(
  timeline: TimelineSnapshotLike,
  turns: readonly TimelineTurn[] = extractTimelineTurns(timeline),
): CompletedTimelineTurn[] {
  return turns.flatMap(({ status, ...turn }) => (status === "completed" ? [turn] : []));
}

export function resolveShipAskMessageFromTimeline(
  timeline: TimelineSnapshotLike,
  ask: Pick<Ask, "id" | "taskKey" | "askedAt">,
  completedTurns: readonly CompletedTimelineTurn[] = extractCompletedTimelineTurns(timeline),
): number | null {
  if (predatesTimeline(timeline, ask.askedAt)) return MESSAGE_SEQ_NONE;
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

type IdleLinkDeps = Pick<CommandDeps, "bb" | "store" | "notes" | "ship" | "now">;

/** Link a Captain's open ship asks and banner notes to their Captain messages on `thread.idle`. */
export function createIdleLinker(deps: IdleLinkDeps, signal: AbortSignal) {
  const passes = new Map<string, { again: boolean; promise: Promise<void> }>();
  const guard = (captainId: string, what: string, run: () => void) => {
    try {
      run();
    } catch (error) {
      deps.bb.log.warn(`linking ${what} for ${captainId}: ${errorMessage(error)}`);
    }
  };
  const once = async (captainId: string): Promise<void> => {
    const shipAsks = deps.store
      .pendingAsksOf(captainId)
      .filter((ask) => ask.kind === "ship" && ask.answer === null && ask.messageSeq === null);
    const notes = deps.notes.unlinkedOf(captainId, deps.now());
    if (shipAsks.length === 0 && notes.length === 0) return;
    let timeline: TimelineSnapshotLike;
    try {
      timeline = await deps.bb.sdk.threads.timeline({
        threadId: captainId,
        includeNestedRows: "false",
        signal,
      });
    } catch {
      return;
    }
    if (signal.aborted) return;
    const turns = extractTimelineTurns(timeline);
    const completed = extractCompletedTimelineTurns(timeline, turns);
    const linkedAsks: string[] = [];
    guard(captainId, "ship asks", () => {
      for (const ask of shipAsks) {
        const seq = resolveShipAskMessageFromTimeline(timeline, ask, completed);
        if (seq !== null && deps.store.setAskMessageSeqOnce(ask.id, seq) && seq >= 0) {
          linkedAsks.push(ask.id);
        }
      }
    });
    let linkedNote = false;
    guard(captainId, "notes", () => {
      for (const note of notes) {
        const seq = resolveNoteMessageFromTimeline(timeline, note, turns);
        if (seq !== null && deps.notes.setMessageSeqOnce(note.id, seq) && seq >= 0) {
          linkedNote = true;
        }
      }
    });
    for (const askId of linkedAsks) deps.ship.evict(askId);
    const tags = [
      ...(linkedAsks.length > 0 ? [asksTag(captainId)] : []),
      ...(linkedNote ? [notesTag(captainId)] : []),
    ];
    if (tags.length > 0) deps.bb.rpc.experimental_invalidate(tags);
  };

  return (captainId: string): Promise<void> => {
    if (signal.aborted) return Promise.resolve();
    const running = passes.get(captainId);
    if (running !== undefined) {
      running.again = true;
      return running.promise;
    }
    const pass = { again: false, promise: Promise.resolve() };
    pass.promise = (async () => {
      try {
        do {
          pass.again = false;
          await once(captainId).catch((error: unknown) => {
            deps.bb.log.warn(`linking for ${captainId}: ${errorMessage(error)}`);
          });
        } while (pass.again && !signal.aborted);
      } finally {
        if (passes.get(captainId) === pass) passes.delete(captainId);
      }
    })();
    passes.set(captainId, pass);
    return pass.promise;
  };
}
