import { checkLinkUrl, type BrowserSessionRef, type ItemLink } from "../../contract/link.ts";
import { ASK_KINDS, type AskKind } from "../../contract/queue.ts";
import { SUPERSEDED_ANSWER, type ShipPath } from "../../contract/ship.ts";
import type { ShipVerdict } from "../roles.ts";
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
  askedAt: number;
  answer: string | null;
  answeredAt: number | null;
  /** Who recorded the answer; null when unanswered or answered before this was kept. */
  answeredBy: Answerer | null;
  answerDeliveredAt: number | null;
  /** Sends of the answer tried so far; the background check stops at `ANSWER_MAX_ATTEMPTS`. */
  deliveryAttempts: number;
  nextDeliveryAt: number | null;
} & Defer;

type AskRecord = {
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
  link_url: string | null;
  link_label: string | null;
  link_bb_browser: number | null;
  browser_session: string | null;
  asked_at: number;
  answer: string | null;
  answered_at: number | null;
  answered_by: Answerer | null;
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
    link: linkOf(row),
    browser: browserOf(row.browser_session),
    askedAt: row.asked_at,
    answer: row.answer,
    answeredAt: row.answered_at,
    answeredBy: row.answered_by,
    answerDeliveredAt: row.answer_delivered_at,
    deliveryAttempts: row.delivery_attempts,
    nextDeliveryAt: row.next_delivery_at,
    snoozedUntil: row.snoozed_until,
    skipOrder: row.skip_order,
  };
}

/** The stored link columns as an `ItemLink`; null when the ask has none. */
export function linkOf(row: {
  link_url: string | null;
  link_label: string | null;
  link_bb_browser: number | null;
}): ItemLink | null {
  if (row.link_url === null || row.link_label === null) return null;
  // Only what the CLI would accept is ever served; a row edited by hand shows no link.
  if (!checkLinkUrl(row.link_url).ok || row.link_label.length > 80) return null;
  return { url: row.link_url, label: row.link_label, bbBrowser: row.link_bb_browser === 1 };
}

/** A stored `browser_session` JSON as a `BrowserSessionRef`; null when absent or unreadable. */
export function browserOf(json: string | null): BrowserSessionRef | null {
  if (json === null) return null;
  try {
    const value = JSON.parse(json) as Partial<BrowserSessionRef>;
    if (
      typeof value.sessionId === "string" &&
      typeof value.threadId === "string" &&
      typeof value.hostId === "string" &&
      (value.backend === "desktop" || value.backend === "local")
    ) {
      return {
        sessionId: value.sessionId,
        threadId: value.threadId,
        hostId: value.hostId,
        backend: value.backend,
      };
    }
  } catch {
    // An unreadable row shows no session rather than failing the banner.
  }
  return null;
}

/** The columns an action takes, in `link_url, link_label, link_bb_browser, browser_session` order. */
export function actionColumns(
  link: ItemLink | null,
  browser: BrowserSessionRef | null,
): [string | null, string | null, number | null, string | null] {
  return [
    link?.url ?? null,
    link?.label ?? null,
    link === null ? null : Number(link.bbBrowser),
    browser === null ? null : JSON.stringify(browser),
  ];
}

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
             AND (answer IS NULL OR answer IN ('Ship', 'Merge'))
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
        | "answeredAt"
        | "answeredBy"
        | "answerDeliveredAt"
        | "deliveryAttempts"
        | "nextDeliveryAt"
        | "link"
        | "browser"
        | keyof Defer
      > &
        Partial<Pick<Ask, "head" | "verdict" | "shipPath" | "shipData" | "link" | "browser">>,
    ): Ask {
      return db.transaction(() => {
        const { last } = db
          .prepare<[], { last: number | null }>(
            "SELECT MAX(CAST(substr(id, 2) AS INTEGER)) AS last FROM asks",
          )
          .get() ?? { last: null };
        const id = `a${(last ?? 0) + 1}`;
        db.prepare(
          `INSERT INTO asks (id, captain_id, task_key, kind, head, verdict, ship_path, ship_data, text, detail, options, asked_at,
             link_url, link_label, link_bb_browser, browser_session)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          ask.askedAt,
          ...actionColumns(ask.link ?? null, ask.browser ?? null),
        );
        return toAsk(selectAsk.get(id) as AskRecord);
      })();
    },
    /** Replace an open ask's link and browser session, as a rerun with new ones does. */
    setAskAction(id: string, link: ItemLink | null, browser: BrowserSessionRef | null): void {
      db.prepare(
        `UPDATE asks SET link_url = ?, link_label = ?, link_bb_browser = ?, browser_session = ?
         WHERE id = ? AND answer IS NULL`,
      ).run(...actionColumns(link, browser), id);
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
     * statement so a concurrent user answer is never stamped delivered.
     */
    answerAsk(
      id: string,
      answer: string,
      by: Answerer,
      at: number,
      options?: { delivered?: boolean },
    ): boolean {
      const deliveredAt = options?.delivered === true ? at : null;
      return (
        db
          .prepare(
            `UPDATE asks
             SET answer = ?, answered_by = ?, answered_at = ?,
                 answer_delivered_at = COALESCE(answer_delivered_at, ?)
             WHERE id = ? AND answer IS NULL`,
          )
          .run(answer, by, at, deliveredAt, id).changes === 1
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
    /** Later or Skip on an ask. */
    deferAsk(id: string, defer: Partial<Defer>): void {
      db.prepare(
        `UPDATE asks SET snoozed_until = COALESCE(?, snoozed_until),
           skip_order = COALESCE(?, skip_order) WHERE id = ?`,
      ).run(defer.snoozedUntil ?? null, defer.skipOrder ?? null, id);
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
    releaseNotice(key: string, claimedAt: number): void {
      db.prepare("UPDATE notices SET sent_at = NULL WHERE key = ? AND sent_at = ?").run(
        key,
        claimedAt,
      );
    },
    /** Later or Skip on a banner row with no ask, kept in `notices` under the row's key. */
    deferNotice(key: string, at: number, defer: Partial<Defer>): void {
      db.prepare(
        `INSERT INTO notices (key, first_seen, snoozed_until, skip_order) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET
           snoozed_until = COALESCE(excluded.snoozed_until, notices.snoozed_until),
           skip_order = COALESCE(excluded.skip_order, notices.skip_order)`,
      ).run(key, at, defer.snoozedUntil ?? null, defer.skipOrder ?? null);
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
