/**
 * One-time Captain message resolution for ship asks and banner notes on `thread.idle`.
 */
import { Effect } from "effect";
import { asksTag, notesTag } from "../contract/rpc.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { errorMessage } from "../core/errors.ts";
import { call, supervised } from "./effects.ts";
import { keyedPasses } from "./passes.ts";
import type { Fork } from "./runtime.ts";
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
  const key = target.taskKey?.trim();
  if (key && new RegExp(`(?<![A-Za-z0-9-])${escapeRegExp(key)}(?![A-Za-z0-9-])`, "iu").test(text))
    return true;
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(target.askId)}(?![A-Za-z0-9_])`, "iu").test(
    text,
  );
}

export const isSuppressedTimelineRow = (row: TimelineRowLike): boolean =>
  (row as { presentation?: { suppress?: unknown } | null }).presentation?.suppress === true;

export const isSubagentTimelineRow = (row: TimelineRowLike): boolean => {
  const parent = (row as { parentToolCallId?: unknown }).parentToolCallId;
  return typeof parent === "string" && parent !== "";
};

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

const makeTurn = (turnId: string, init: Partial<TurnAcc> = {}): TurnAcc => ({
  turnId,
  hasAgentActivity: false,
  hasSummaryTurnRow: false,
  status: "completed",
  startedAt: Number.POSITIVE_INFINITY,
  completedAt: null,
  latestCreatedAt: Number.NEGATIVE_INFINITY,
  terminalMessage: null,
  ...init,
});

function addRowToGroups(groups: TurnAcc[], byTurnId: Map<string, TurnAcc>, row: TimelineRowLike) {
  if (isSubagentTimelineRow(row) || isSuppressedTimelineRow(row)) return;
  if (!row.turnId) {
    const terminalMessage = row.kind === "conversation" ? asVisibleAssistantMessage(row) : null;
    if (terminalMessage) {
      groups.push(
        makeTurn(row.id, {
          hasAgentActivity: true,
          startedAt: row.startedAt,
          completedAt: row.createdAt,
          latestCreatedAt: row.createdAt,
          terminalMessage,
        }),
      );
    }
    return;
  }
  let group = byTurnId.get(row.turnId);
  if (!group) {
    byTurnId.set(row.turnId, (group = makeTurn(row.turnId)));
    groups.push(group);
  }
  applyRowToTurn(group, row);
}

export function extractTimelineTurns(timeline: TimelineSnapshotLike): TimelineTurn[] {
  const ordered = timeline.rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => a.row.sourceSeqStart - b.row.sourceSeqStart || a.index - b.index);
  const groups: TurnAcc[] = [];
  const byTurnId = new Map<string, TurnAcc>();
  for (const { row } of ordered) addRowToGroups(groups, byTurnId, row);

  const last = timeline.activeThinking != null ? groups.at(-1) : undefined;
  if (last && !last.hasSummaryTurnRow) last.status = "pending";
  const activeTurnIds = new Set(
    [...(timeline.activeWorkflows ?? []), ...(timeline.activeBackgroundCommands ?? [])]
      .map((item) => item.turnId)
      .filter((id): id is string => typeof id === "string" && id !== ""),
  );
  return groups.flatMap((g): TimelineTurn[] => {
    const completedAt = g.completedAt ?? g.latestCreatedAt;
    if (!g.hasAgentActivity || !Number.isFinite(completedAt) || !Number.isFinite(g.startedAt))
      return [];
    return [
      {
        turnId: g.turnId,
        status: activeTurnIds.has(g.turnId) ? "pending" : g.status,
        startedAt: g.startedAt,
        completedAt,
        terminalMessage: g.terminalMessage,
      },
    ];
  });
}

export const extractCompletedTimelineTurns = (
  timeline: TimelineSnapshotLike,
  turns: readonly TimelineTurn[] = extractTimelineTurns(timeline),
): CompletedTimelineTurn[] =>
  turns.flatMap(({ status, ...turn }) => (status === "completed" ? [turn] : []));

export function resolveShipAskMessageFromTimeline(
  timeline: TimelineSnapshotLike,
  ask: Pick<Ask, "id" | "taskKey" | "askedAt">,
  completedTurns: readonly CompletedTimelineTurn[] = extractCompletedTimelineTurns(timeline),
): number | null {
  if (predatesTimeline(timeline, ask.askedAt)) return MESSAGE_SEQ_NONE;
  const firstTurn = completedTurns.find((turn) => turn.completedAt >= ask.askedAt);
  if (!firstTurn) return null;
  const msg = firstTurn.terminalMessage;
  return msg &&
    msg.createdAt >= ask.askedAt &&
    matchesAskMessage(msg.text, { askId: ask.id, taskKey: ask.taskKey })
    ? msg.seq
    : MESSAGE_SEQ_NONE;
}

type IdleLinkDeps = Pick<CommandDeps, "bb" | "store" | "notes" | "ship" | "now">;

/** Link a Captain's open ship asks and banner notes to their Captain messages on `thread.idle`. */
export function createIdleLinker(deps: IdleLinkDeps, fork: Fork) {
  const link = Effect.fnUntraced(function* (captainId: string) {
    const shipAsks = deps.store
      .pendingAsksOf(captainId)
      .filter((ask) => ask.kind === "ship" && ask.answer === null && ask.messageSeq === null);
    const notes = deps.notes.unlinkedOf(captainId, deps.now());
    if (shipAsks.length === 0 && notes.length === 0) return;
    const timeline = yield* call((signal) =>
      deps.bb.sdk.threads.timeline({ threadId: captainId, includeNestedRows: "false", signal }),
    ).pipe(Effect.orElseSucceed(() => null));
    if (timeline === null) return;
    const turns = extractTimelineTurns(timeline);
    const completed = extractCompletedTimelineTurns(timeline, turns);
    const run = (what: string, fn: () => void) => {
      try {
        fn();
      } catch (error) {
        deps.bb.log.warn(`linking ${what} for ${captainId}: ${errorMessage(error)}`);
      }
    };
    const tags: string[] = [];
    run("ship asks", () => {
      let linked = false;
      for (const ask of shipAsks) {
        const seq = resolveShipAskMessageFromTimeline(timeline, ask, completed);
        if (seq !== null && deps.store.setAskMessageSeqOnce(ask.id, seq) && seq >= 0) {
          deps.ship.evict(ask.id);
          linked = true;
        }
      }
      if (linked) tags.push(asksTag(captainId));
    });
    run("notes", () => {
      let linked = false;
      for (const note of notes) {
        const seq = resolveNoteMessageFromTimeline(timeline, note, turns);
        if (seq !== null && deps.notes.setMessageSeqOnce(note.id, seq) && seq >= 0) linked = true;
      }
      if (linked) tags.push(notesTag(captainId));
    });
    if (tags.length > 0) deps.bb.rpc.experimental_invalidate(tags);
  });
  return keyedPasses(fork, (captainId) =>
    link(captainId).pipe(
      supervised((error) => deps.bb.log.warn(`linking for ${captainId}: ${errorMessage(error)}`)),
    ),
  );
}
