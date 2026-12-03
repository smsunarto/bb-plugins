import type { z } from "zod";
import type { BrowserSessionRef, ItemLink } from "../../contract/link.ts";
import { ASK_KINDS, type AskKind } from "../../contract/queue.ts";
import { ANSWER_TRIM_SQL } from "../../contract/ask-answer.ts";
import { DISMISSED_ANSWER, SUPERSEDED_ANSWER, type ShipPath } from "../../contract/ship.ts";
import {
  stepProgressSchema,
  stepsSchema,
  type Step,
  type StepProgress,
} from "../../contract/steps.ts";
import type { ShipVerdict } from "../roles.ts";
import { actionColumns, actionOf, type Action, type ActionRecord } from "./action.ts";
import type { Database } from "./migrations.ts";

export { ASK_KINDS, type AskKind };

/**
 * `notices` keys. Each names one condition once, so a plugin reload neither
 * repeats a once-only send nor restarts a clock.
 */
export const NOTICE = {
  /** A stall under one report-due mark: first seen by a pass, sent when the Captain was woken. */
  stall: (threadId: string, dueSince: number) => `stall:${threadId}:${dueSince}`,
  /** The first pass that saw a crew thread idle with only background commands running. */
  command: (threadId: string, dueSince: number) => `command:${threadId}:${dueSince}`,
  /** A crew thread seen in `error`, for Since you left. */
  failed: (threadId: string) => `failed:${threadId}`,
  /** The Captain's wake line for one fallback, claimed before it is sent. */
  fallbackWake: (threadId: string) => `fallback:${threadId}`,
  /** A crew failure read and judged not to need a fallback, at the thread's last update. */
  noFallback: (threadId: string, updatedAt: number) => `nofallback:${threadId}:${updatedAt}`,
  askPush: (askId: string) => `push:ask:${askId}`,
  answerPush: (askId: string) => `push:answer:${askId}`,
  undeliverablePush: (commentId: string) => `push:undeliverable:${commentId}`,
  /** A Captain's title checked once for the retired " Captain" suffix. */
  titleSuffix: (threadId: string) => `title-suffix:${threadId}`,
  /** Later and Skip on a banner row that has no ask: the row's own key. */
  blocked: (interactionId: string) => `blocked:${interactionId}`,
  /** The banner asked a crew thread to reopen this ended browser session. */
  reopenBrowser: (sessionId: string) => `reopen-browser:${sessionId}`,
  captainHealth: (captainId: string, since: number) => `health:${captainId}:${since}`,
  reportHealth: (commentId: string) => `health:report:${commentId}`,
  answerHealth: (askId: string) => `health:answer:${askId}`,
  /** The one-time backfill of `task_owners`, marked sent once it ran to the end. */
  ownerBackfill: "owner-backfill",
  /** The one-time backfill of `issue_threads`, `issue_verdicts` and `crew_reports` from Tasks. */
  issueBackfill: "issue-backfill",
  /** One built-in daily routine seeded once for a Captain; a removed default never comes back. */
  defaultRoutine: (threadId: string, key: string) => `default-routine:${threadId}:${key}`,
} as const;

/** Later and Skip on a banner row. */
export type Defer = { snoozedUntil: number | null; skipOrder: number | null };

/**
 * Stored in `asks.message_seq` once the first completed Captain turn after
 * `asked_at` did not name the task/ask (or the ask predates the timeline window),
 * permanently selecting the task-page fallback without rescanning on later idles.
 */
export const MESSAGE_SEQ_NONE = -1;

/** Converts stored `asks.message_seq` (`null` unresolved, `-1` none, `>= 0` seq) to a public seq or null. */
export function visibleMessageSeq(messageSeq: number | null): number | null {
  return messageSeq !== null && messageSeq >= 0 ? messageSeq : null;
}

/** Who answered an ask: the user, through the banner or a terminal, or its Captain. */
export type Answerer = "user" | "captain";

/** An open decision waiting on the user: the one piece of work-facing state Captain owns. */
export type Ask = {
  id: string;
  captainId: string;
  taskKey: string | null;
  kind: AskKind;
  /** Full 40-hex commit id a ship ask covers; null for other kinds and older rows. */
  head: string | null;
  /** Review verdict a ship ask covers; null for other kinds and older rows. */
  verdict: ShipVerdict | null;
  /** Recorded ship path (`pr` or `direct`); null for other kinds and older rows. */
  shipPath: ShipPath | null;
  /** Captured JSON snapshot of ship review work at `head`; null for other kinds or older rows. */
  shipData: string | null;
  /** Captain thread message seq resolved once on thread.idle; null until found. */
  messageSeq: number | null;
  text: string;
  detail: string;
  /** Rendered as buttons; the first is recommended. */
  options: string[];
  /** An access ask's direct link; null when it has none. */
  link: ItemLink | null;
  /** An access ask's browser-automation session; null when it has none. */
  browser: BrowserSessionRef | null;
  /** Each option's one-line explanation, aligned with `options`; empty when none has one. */
  optionDetails: (string | null)[];
  /** A steps ask's steps, walked one at a time in the banner; null for any other ask. */
  steps: Step[] | null;
  /** Where the user is in `steps`; null until the first move, and for an ask without steps. */
  stepProgress: StepProgress | null;
  askedAt: number;
  answer: string | null;
  /** A plan ask's Request changes text, written with its answer; null otherwise. */
  feedback: string | null;
  answeredAt: number | null;
  /** Who recorded the answer; null when unanswered or answered before this was kept. */
  answeredBy: Answerer | null;
  /**
   * When the user dismissed it from the banner: closed with `DISMISSED_ANSWER`,
   * which means "not now", not an answer. Null for every other ask.
   */
  dismissedAt: number | null;
  answerDeliveredAt: number | null;
  /** Sends of the answer tried so far; the background check stops at `ANSWER_MAX_ATTEMPTS`. */
  deliveryAttempts: number;
  nextDeliveryAt: number | null;
} & Defer;

type AskRecord = ActionRecord & {
  id: string;
  captain_id: string;
  task_key: string | null;
  kind: AskKind;
  head: string | null;
  verdict: ShipVerdict | null;
  ship_path: ShipPath | null;
  ship_data: string | null;
  message_seq: number | null;
  text: string;
  detail: string;
  options: string | null;
  /** JSON array aligned with `options`; null when no option has a detail. */
  option_details: string | null;
  /** JSON `Step[]`; null for an ask without steps. */
  steps: string | null;
  /** JSON `StepProgress`; null until the user first moves. */
  step_progress: string | null;
  asked_at: number;
  answer: string | null;
  feedback: string | null;
  answered_at: number | null;
  answered_by: Answerer | null;
  dismissed_at?: number | null;
  answer_delivered_at: number | null;
  delivery_attempts: number;
  next_delivery_at: number | null;
  snoozed_until: number | null;
  skip_order: number | null;
};

function toAsk(row: AskRecord): Ask {
  return {
    id: row.id,
    captainId: row.captain_id,
    taskKey: row.task_key,
    kind: row.kind,
    head: row.head,
    verdict: row.verdict,
    shipPath: row.ship_path,
    shipData: row.ship_data,
    messageSeq: row.message_seq,
    text: row.text,
    detail: row.detail,
    options: row.options === null ? [] : (JSON.parse(row.options) as string[]),
    ...actionOf(row),
    optionDetails:
      row.option_details === null ? [] : (JSON.parse(row.option_details) as (string | null)[]),
    steps: parseColumn(stepsSchema, row.steps),
    stepProgress: parseColumn(stepProgressSchema, row.step_progress),
    askedAt: row.asked_at,
    answer: row.answer,
    feedback: row.feedback ?? null,
    answeredAt: row.answered_at,
    answeredBy: row.answered_by,
    dismissedAt: row.dismissed_at ?? null,
    answerDeliveredAt: row.answer_delivered_at,
    deliveryAttempts: row.delivery_attempts,
    nextDeliveryAt: row.next_delivery_at,
    snoozedUntil: row.snoozed_until,
    skipOrder: row.skip_order,
  };
}

/** A JSON column read back through its schema; null when empty or unreadable. */
function parseColumn<T>(schema: z.ZodType<T>, json: string | null): T | null {
  if (json == null) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * The open asks of one Captain with a secret step, and whether there is one.
 * Both name `answer IS NULL AND steps IS NOT NULL`, so they search the
 * `asks_open_steps` partial index rather than scan answered history.
 */
export const OPEN_SECRET_STEP_ASKS_SQL = `SELECT * FROM asks
  WHERE captain_id = ? AND answer IS NULL AND steps IS NOT NULL
    AND steps LIKE '%"kind":"secret"%'
  ORDER BY asked_at, rowid`;
/** A dismissal no send has started on yet: Undo can still reopen it. */
const UNDOABLE = `dismissed_at IS NOT NULL AND answer_delivered_at IS NULL AND delivery_attempts = 0`;
const OPEN_OR_UNDOABLE = `answer IS NULL OR (${UNDOABLE})`;

export const HAS_OPEN_SECRET_STEP_SQL = `SELECT 1 AS one FROM asks
  WHERE captain_id = ? AND answer IS NULL AND steps IS NOT NULL
    AND steps LIKE '%"kind":"secret"%' LIMIT 1`;

export function asksTables(db: Database) {
  const selectAsk = db.prepare<[string], AskRecord>("SELECT * FROM asks WHERE id = ?");

  return {
    ask(id: string): Ask | null {
      const row = selectAsk.get(id.trim().toLowerCase());
      return row === undefined ? null : toAsk(row);
    },
    /** This Captain's asks, oldest first; with `open`, only the unanswered ones. */
    asksOf(captainId: string, filter: { open?: boolean } = {}): Ask[] {
      const where = filter.open === true ? " AND answer IS NULL" : "";
      return db
        .prepare<[string], AskRecord>(
          `SELECT * FROM asks WHERE captain_id = ?${where} ORDER BY asked_at, rowid`,
        )
        .all(captainId)
        .map(toAsk);
    },
    /**
     * This Captain's open asks with a secret step, oldest first: only rows whose
     * steps name one are read and parsed. The crew read binds their requests.
     */
    openSecretStepAsks(captainId: string): Ask[] {
      return db.prepare<[string], AskRecord>(OPEN_SECRET_STEP_ASKS_SQL).all(captainId).map(toAsk);
    },
    /** Whether one of this Captain's open asks has a secret step, without reading the rows. */
    hasOpenSecretStep(captainId: string): boolean {
      return (
        db.prepare<[string], { one: number }>(HAS_OPEN_SECRET_STEP_SQL).get(captainId) !== undefined
      );
    },
    /** Open or undelivered asks for one Captain, oldest first (filtered in SQL). */
    pendingAsksOf(captainId: string): Ask[] {
      return db
        .prepare<[string], AskRecord>(
          `SELECT * FROM asks
           WHERE captain_id = ? AND (answer IS NULL OR answer_delivered_at IS NULL)
           ORDER BY asked_at, rowid`,
        )
        .all(captainId)
        .map(toAsk);
    },
    /** Every Captain's open asks on one task, oldest first. */
    openAsksOnTask(taskKey: string): Ask[] {
      return db
        .prepare<[string], AskRecord>(
          "SELECT * FROM asks WHERE task_key = ? AND answer IS NULL ORDER BY asked_at, rowid",
        )
        .all(taskKey)
        .map(toAsk);
    },
    /** The open ask with this kind, task and text, so a rerun of `ask` finds the first. */
    findOpenAsk(
      captainId: string,
      kind: AskKind,
      taskKey: string | null,
      text: string,
    ): Ask | null {
      const row = db
        .prepare<[string, AskKind, string | null, string], AskRecord>(
          `SELECT * FROM asks WHERE captain_id = ? AND kind = ? AND task_key IS ? AND text = ?
             AND answer IS NULL ORDER BY rowid LIMIT 1`,
        )
        .get(captainId, kind, taskKey, text);
      return row === undefined ? null : toAsk(row);
    },
    /**
     * An open or already-approved ship ask for this task, head and review verdict,
     * regardless of title changes, so an approved head never gets a second ship ask.
     */
    findShipAskForHead(
      captainId: string,
      taskKey: string,
      head: string,
      verdict: ShipVerdict,
    ): Ask | null {
      const row = db
        .prepare<[string, string, string, ShipVerdict], AskRecord>(
          `SELECT * FROM asks
           WHERE captain_id = ? AND kind = 'ship' AND task_key = ? AND head = ? AND verdict = ?
             AND (answer IS NULL OR TRIM(answer, ${ANSWER_TRIM_SQL}) IN ('Ship', 'Merge'))
           ORDER BY CASE WHEN answer IS NULL THEN 0 ELSE 1 END, rowid LIMIT 1`,
        )
        .get(captainId, taskKey, head, verdict);
      return row === undefined ? null : toAsk(row);
    },
    /**
     * For each task, the snapshot (`ship_data`, maybe null) of this Captain's
     * newest ship ask at that task's lowercase full-sha head, answered or not
     * but never superseded, so a ready task never points at a change an older
     * review round pinned. One read for every task; tasks with none are absent.
     */
    shipSnapshotsAt(
      captainId: string,
      heads: ReadonlyMap<string, string>,
    ): Map<string, string | null> {
      const found = new Map<string, string | null>();
      if (heads.size === 0) return found;
      const keys = [...heads.keys()];
      const rows = db
        .prepare<string[], { task_key: string; head: string | null; ship_data: string | null }>(
          `SELECT task_key, head, ship_data FROM asks
           WHERE captain_id = ? AND kind = 'ship' AND (answer IS NULL OR answer <> ?)
             AND task_key IN (${keys.map(() => "?").join(", ")})
           ORDER BY asked_at DESC, rowid DESC`,
        )
        .all(captainId, SUPERSEDED_ANSWER, ...keys);
      for (const row of rows) {
        if (found.has(row.task_key) || row.head?.toLowerCase() !== heads.get(row.task_key)) {
          continue;
        }
        found.set(row.task_key, row.ship_data);
      }
      return found;
    },
    /** Insert an ask under the next short id, `a1`, `a2`, …. */
    openAsk(
      ask: Omit<
        Ask,
        | "id"
        | "head"
        | "verdict"
        | "shipPath"
        | "shipData"
        | "messageSeq"
        | "answer"
        | "feedback"
        | "answeredAt"
        | "answeredBy"
        | "dismissedAt"
        | "answerDeliveredAt"
        | "deliveryAttempts"
        | "nextDeliveryAt"
        | "link"
        | "browser"
        | "optionDetails"
        | "steps"
        | "stepProgress"
        | keyof Defer
      > &
        Partial<
          Pick<
            Ask,
            | "head"
            | "verdict"
            | "shipPath"
            | "shipData"
            | "link"
            | "browser"
            | "optionDetails"
            | "steps"
          >
        >,
    ): Ask {
      return db.transaction(() => {
        const { last } = db
          .prepare<[], { last: number | null }>(
            "SELECT MAX(CAST(substr(id, 2) AS INTEGER)) AS last FROM asks",
          )
          .get() ?? { last: null };
        const id = `a${(last ?? 0) + 1}`;
        db.prepare(
          `INSERT INTO asks (id, captain_id, task_key, kind, head, verdict, ship_path, ship_data, text, detail, options, option_details, asked_at,
             link_url, link_label, link_bb_browser, browser_session, steps)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          ask.captainId,
          ask.taskKey,
          ask.kind,
          ask.head ?? null,
          ask.verdict ?? null,
          ask.shipPath ?? null,
          ask.shipData ?? null,
          ask.text,
          ask.detail,
          ask.options.length === 0 ? null : JSON.stringify(ask.options),
          (ask.optionDetails ?? []).some((detail) => detail !== null)
            ? JSON.stringify(ask.optionDetails)
            : null,
          ask.askedAt,
          ...actionColumns({ link: ask.link ?? null, browser: ask.browser ?? null }),
          ask.steps == null ? null : JSON.stringify(ask.steps),
        );
        return toAsk(selectAsk.get(id) as AskRecord);
      })();
    },
    /** Replace an open ask's link and browser session, as a rerun with new ones does. */
    setAskAction(id: string, action: Action): void {
      db.prepare(
        `UPDATE asks SET link_url = ?, link_label = ?, link_bb_browser = ?, browser_session = ?
         WHERE id = ? AND answer IS NULL`,
      ).run(...actionColumns(action), id);
    },
    /**
     * The step, open or answered, whose progress holds `interaction`, other
     * than `askId`'s step `index`, as "step N of aN"; null when none does. A
     * request fills one step ever, so a submitted one is never bound twice.
     */
    askHoldingInteraction(interaction: string, askId: string, index: number): string | null {
      const rows = db
        .prepare<[string], { id: string; step_progress: string }>(
          `SELECT id, step_progress FROM asks WHERE steps IS NOT NULL AND instr(step_progress, ?) > 0`,
        )
        .all(`"interaction":${JSON.stringify(interaction)}`);
      for (const row of rows) {
        const progress = parseColumn(stepProgressSchema, row.step_progress);
        const at = (progress?.bindings ?? []).findIndex(
          (binding, step) =>
            binding?.interaction === interaction && !(row.id === askId && step === index),
        );
        if (at !== -1) return `step ${at + 1} of ${row.id}`;
      }
      return null;
    },
    /**
     * Change an open steps ask's progress from what it holds now. `change`
     * gets the ask as stored and returns the new progress, or null to leave
     * it; it may throw to refuse. The write is compare-and-set on the stored
     * text, so progress built from an older read never lands: a lost race
     * reads again and asks `change` again. Null once the ask is answered or
     * gone. Call it after any await, never with progress read before one.
     */
    updateStepProgress(
      id: string,
      change: (ask: Ask) => StepProgress | null,
    ): { progress: StepProgress | null; changed: boolean } | null {
      const read = db.prepare<[string], AskRecord>(
        "SELECT * FROM asks WHERE id = ? AND answer IS NULL AND steps IS NOT NULL",
      );
      const write = db.prepare(
        "UPDATE asks SET step_progress = ? WHERE id = ? AND answer IS NULL AND step_progress IS ?",
      );
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const row = read.get(id);
        if (row === undefined) return null;
        const ask = toAsk(row);
        const next = change(ask);
        if (next === null) return { progress: ask.stepProgress, changed: false };
        if (write.run(JSON.stringify(next), id, row.step_progress).changes > 0) {
          return { progress: next, changed: true };
        }
      }
      throw new Error(`the progress of ${id} kept changing; try again`);
    },
    /** Persist a captured ship-review snapshot for a ship ask if none is stored yet; true when it wrote. */
    setAskShipData(id: string, shipData: string): boolean {
      return (
        db
          .prepare("UPDATE asks SET ship_data = ? WHERE id = ? AND ship_data IS NULL")
          .run(shipData, id).changes > 0
      );
    },
    /**
     * Persist the Captain thread message seq for an ask once; returns true only
     * when this call wrote the seq (no-op if already linked).
     */
    setAskMessageSeqOnce(id: string, messageSeq: number): boolean {
      const result = db
        .prepare("UPDATE asks SET message_seq = ? WHERE id = ? AND message_seq IS NULL")
        .run(messageSeq, id);
      return result.changes > 0;
    },
    /**
     * Record an answer and who gave it once; returns true only when this call
     * wrote the answer. With `delivered: true`, marks delivery in the same
     * statement so a concurrent user answer is never stamped delivered. A
     * plan ask's `feedback` is written in the same statement, so a send never
     * finds the answer without it.
     */
    answerAsk(
      id: string,
      answer: string,
      by: Answerer,
      at: number,
      options?: { delivered?: boolean; feedback?: string | null },
    ): boolean {
      const deliveredAt = options?.delivered === true ? at : null;
      return (
        db
          .prepare(
            `UPDATE asks
             SET answer = ?, feedback = ?, answered_by = ?, answered_at = ?,
                 answer_delivered_at = COALESCE(answer_delivered_at, ?)
             WHERE id = ? AND answer IS NULL`,
          )
          .run(answer, options?.feedback ?? null, by, at, deliveredAt, id).changes === 1
      );
    },
    markAnswerDelivered(id: string, at: number): void {
      db.prepare(
        "UPDATE asks SET answer_delivered_at = ? WHERE id = ? AND answer_delivered_at IS NULL",
      ).run(at, id);
    },
    /**
     * Claim the next send of an undelivered answer: true for the one caller
     * whose count still matched, so `ask resolve` and the background check
     * never send the same attempt twice.
     */
    claimAnswerAttempt(id: string, attempts: number, nextAt: number): boolean {
      return (
        db
          .prepare(
            `UPDATE asks SET delivery_attempts = delivery_attempts + 1, next_delivery_at = ?
             WHERE id = ? AND delivery_attempts = ? AND answer IS NOT NULL
               AND answer_delivered_at IS NULL`,
          )
          .run(nextAt, id, attempts).changes === 1
      );
    },
    /** Answered, undelivered asks of live Captains: every one, or only those under `maxAttempts`. */
    undeliveredAnswers(maxAttempts?: number): Ask[] {
      return db
        .prepare<[number], AskRecord>(
          `SELECT asks.* FROM asks JOIN captains ON captains.thread_id = asks.captain_id
           WHERE captains.archived_at IS NULL AND asks.answer IS NOT NULL
             AND asks.answer_delivered_at IS NULL AND asks.delivery_attempts < ?
           ORDER BY asks.answered_at, asks.rowid`,
        )
        .all(maxAttempts ?? Number.MAX_SAFE_INTEGER)
        .map(toAsk);
    },
    /** Later or Skip on an ask; a `snoozedUntil` of null unsnoozes it, an absent one keeps it. */
    deferAsk(id: string, defer: Partial<Defer>): void {
      const clear = defer.snoozedUntil === null ? 1 : 0;
      db.prepare(
        `UPDATE asks SET snoozed_until = CASE WHEN ? THEN NULL ELSE COALESCE(?, snoozed_until) END,
           skip_order = COALESCE(?, skip_order) WHERE id = ?`,
      ).run(clear, defer.snoozedUntil ?? null, defer.skipOrder ?? null, id);
    },
  };
}

/**
 * The writes that close an ask other than by its answer: the user's Dismiss
 * and its Undo, and the Captain's supersede, which also beats an undoable
 * Dismiss. See `UNDOABLE` for when Undo still holds.
 */
export function askClosingTables(db: Database) {
  return {
    /**
     * The task's ship asks a review verdict or a close may supersede: every
     * open one, and every one dismissed whose undo window is still open, so an
     * Undo never brings back a ship ask that a newer verdict replaced.
     */
    supersedableShipAsks(taskKey: string): Ask[] {
      return db
        .prepare<[string], AskRecord>(
          `SELECT * FROM asks WHERE task_key = ? AND kind = 'ship' AND (${OPEN_OR_UNDOABLE})
           ORDER BY asked_at, rowid`,
        )
        .all(taskKey)
        .map(toAsk);
    },
    /**
     * The newest ask the user dismissed with this kind, task and text (for a
     * ship ask, this head), so a new ask can say the user said "not now".
     */
    findDismissedAsk(
      captainId: string,
      kind: AskKind,
      taskKey: string | null,
      match: { text: string } | { head: string },
    ): Ask | null {
      const [column, value] = "head" in match ? ["head", match.head] : ["text", match.text];
      const row = db
        .prepare<[string, AskKind, string | null, string], AskRecord>(
          `SELECT * FROM asks WHERE captain_id = ? AND kind = ? AND task_key IS ? AND ${column} = ?
             AND dismissed_at IS NOT NULL ORDER BY dismissed_at DESC, rowid DESC LIMIT 1`,
        )
        .get(captainId, kind, taskKey, value);
      return row === undefined ? null : toAsk(row);
    },
    /**
     * Close an open ask as the user's Dismiss: `DISMISSED_ANSWER` by the user,
     * its wake due at `wakeAt`, after the undo window. True only when this
     * call closed it.
     */
    dismissAsk(id: string, at: number, wakeAt: number): boolean {
      return (
        db
          .prepare(
            `UPDATE asks SET answer = ?, answered_by = 'user', answered_at = ?, dismissed_at = ?,
               next_delivery_at = ?
             WHERE id = ? AND answer IS NULL`,
          )
          .run(DISMISSED_ANSWER, at, at, wakeAt, id).changes === 1
      );
    },
    /**
     * Undo a Dismiss: the ask opens again exactly as it was, its Later, Skip
     * and step progress untouched. Only while no send of the wake has started,
     * so the Captain never hears of a dismissal that was undone. True only
     * when this call reopened it.
     */
    undismissAsk(id: string): boolean {
      return (
        db
          .prepare(
            `UPDATE asks SET answer = NULL, answered_by = NULL, answered_at = NULL,
               dismissed_at = NULL, next_delivery_at = NULL
             WHERE id = ? AND ${UNDOABLE}`,
          )
          .run(id).changes === 1
      );
    },
    /**
     * Close an open ask, or one dismissed and still undoable, as `Superseded`
     * by the Captain. A dismissal it replaces sends no wake: the supersede
     * is what the Captain hears, as `delivered` says. True only when this
     * call wrote it.
     */
    supersedeAsk(id: string, at: number, delivered: boolean): boolean {
      return (
        db
          .prepare(
            `UPDATE asks SET answer = ?, feedback = NULL, answered_by = 'captain', answered_at = ?,
               dismissed_at = NULL, next_delivery_at = NULL, answer_delivered_at = ?
             WHERE id = ? AND (${OPEN_OR_UNDOABLE})`,
          )
          .run(SUPERSEDED_ANSWER, at, delivered ? at : null, id).changes === 1
      );
    },
  };
}

export function noticesTables(db: Database) {
  function noticeSentAt(key: string): number | null {
    const row = db
      .prepare<[string], { sent_at: number | null }>("SELECT sent_at FROM notices WHERE key = ?")
      .get(key);
    return row?.sent_at ?? null;
  }

  function markNoticeSent(key: string, at: number): void {
    db.prepare(
      `INSERT INTO notices (key, first_seen, sent_at) VALUES (?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET sent_at = excluded.sent_at`,
    ).run(key, at, at);
  }

  return {
    /** When a once-only notice was sent, or null when it never was. */
    noticeSentAt,
    markNoticeSent,
    /** When a notice's condition was first seen: recorded once, then only read. */
    noticeFirstSeen(key: string, at: number): number {
      db.prepare(
        "INSERT INTO notices (key, first_seen) VALUES (?, ?) ON CONFLICT (key) DO NOTHING",
      ).run(key, at);
      return (
        db
          .prepare<[string], { first_seen: number }>("SELECT first_seen FROM notices WHERE key = ?")
          .get(key)?.first_seen ?? at
      );
    },
    /** A notice's first-seen time without recording one. */
    noticeSeenAt(key: string): number | null {
      return (
        db
          .prepare<[string], { first_seen: number }>("SELECT first_seen FROM notices WHERE key = ?")
          .get(key)?.first_seen ?? null
      );
    },
    /**
     * Claim a once-only notice before sending it: true for the one caller that
     * set `sent_at`. A send that fails gives the claim back with `releaseNotice`.
     */
    claimNotice(key: string, at: number): boolean {
      return (
        db
          .prepare(
            `INSERT INTO notices (key, first_seen, sent_at) VALUES (?, ?, ?)
             ON CONFLICT (key) DO UPDATE SET sent_at = excluded.sent_at
             WHERE notices.sent_at IS NULL`,
          )
          .run(key, at, at).changes === 1
      );
    },
    /** Drop a notice, so its condition is seen and sent afresh. */
    forgetNotice(key: string): void {
      db.prepare("DELETE FROM notices WHERE key = ?").run(key);
    },
    releaseNotice(key: string, claimedAt: number): void {
      db.prepare("UPDATE notices SET sent_at = NULL WHERE key = ? AND sent_at = ?").run(
        key,
        claimedAt,
      );
    },
    /**
     * Later or Skip on a banner row with no ask, kept in `notices` under the row's key;
     * a `snoozedUntil` of null unsnoozes it, an absent one keeps it.
     */
    deferNotice(key: string, at: number, defer: Partial<Defer>): void {
      const clear = defer.snoozedUntil === null ? 1 : 0;
      db.prepare(
        `INSERT INTO notices (key, first_seen, snoozed_until, skip_order) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET
           snoozed_until = CASE WHEN ? THEN NULL
             ELSE COALESCE(excluded.snoozed_until, notices.snoozed_until) END,
           skip_order = COALESCE(excluded.skip_order, notices.skip_order)`,
      ).run(key, at, defer.snoozedUntil ?? null, defer.skipOrder ?? null, clear);
    },
    /**
     * Dismiss on a banner row with no ask: hide the row while it still shows
     * `rev` (what its interaction asks; "" for a row whose key already names
     * its condition). Nothing else about the row changes.
     */
    dismissNotice(key: string, rev: string, at: number): void {
      db.prepare(
        `INSERT INTO notices (key, first_seen, dismissed_at, dismissed_rev) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET dismissed_at = excluded.dismissed_at,
           dismissed_rev = excluded.dismissed_rev`,
      ).run(key, at, at, rev);
    },
    /** Undo a row's Dismiss; true only when it was dismissed. */
    undismissNotice(key: string): boolean {
      return (
        db
          .prepare(
            "UPDATE notices SET dismissed_at = NULL, dismissed_rev = NULL WHERE key = ? AND dismissed_at IS NOT NULL",
          )
          .run(key).changes === 1
      );
    },
    /** Whether a row was dismissed while it showed `rev`, so it stays hidden. */
    noticeDismissed(key: string, rev: string): boolean {
      const row = db
        .prepare<[string], { dismissed_rev: string | null }>(
          "SELECT dismissed_rev FROM notices WHERE key = ? AND dismissed_at IS NOT NULL",
        )
        .get(key);
      return row !== undefined && row.dismissed_rev === rev;
    },
    noticeDefer(key: string): Defer {
      const row = db
        .prepare<[string], { snoozed_until: number | null; skip_order: number | null }>(
          "SELECT snoozed_until, skip_order FROM notices WHERE key = ?",
        )
        .get(key);
      return { snoozedUntil: row?.snoozed_until ?? null, skipOrder: row?.skip_order ?? null };
    },
    /** Forget an unsent notice, so its clock starts again the next time its condition is seen. */
    clearUnsentNotice(key: string): void {
      db.prepare("DELETE FROM notices WHERE key = ? AND sent_at IS NULL").run(key);
    },
    /** Whether one built-in default routine was seeded for a Captain: a `notices` marker. */
    defaultRoutineSeeded(captainId: string, key: string): boolean {
      return noticeSentAt(NOTICE.defaultRoutine(captainId, key)) !== null;
    },
    markDefaultRoutineSeeded(captainId: string, key: string, at: number): void {
      markNoticeSent(NOTICE.defaultRoutine(captainId, key), at);
    },
  };
}
