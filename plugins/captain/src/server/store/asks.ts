import {
  activeThread,
  IN_IDS,
  idList,
  parseColumn,
  sqlOps,
  visibleReference,
  type Database,
} from "./sql.ts";
import type { BrowserSessionRef, ItemLink } from "../../core/link.ts";
import { ASK_KINDS, type AskKind } from "../../core/queue.ts";
import { ANSWER_TRIM_SQL } from "../../core/ask-answer.ts";
import { DISMISSED_ANSWER, SUPERSEDED_ANSWER, type ShipPath } from "../../core/ship.ts";
import { stepProgressSchema, stepsSchema, type Step, type StepProgress } from "../../core/steps.ts";
import type { ShipVerdict } from "../../core/roles.ts";
import { actionColumns, actionOf, type ActionRecord } from "./action.ts";

export { ASK_KINDS, type AskKind };

/**
 * `notices` keys. Each names one condition once, so a plugin reload neither
 * repeats a once-only send nor restarts a clock.
 */
export const NOTICE = {
  obligationHealth: (kind: string, id: string) => `health:obligation:${kind}:${id}`,
  /** A stall under one report-due mark: first seen by a pass, sent when the Captain was woken. */
  stall: (threadId: string, dueSince: number) => `stall:${threadId}:${dueSince}`,
  /** The first pass that saw a crew thread idle with only background commands running. */
  command: (threadId: string, dueSince: number) => `command:${threadId}:${dueSince}`,
  /** The Captain's wake line for one fallback, claimed before it is sent. */
  fallbackWake: (threadId: string) => `fallback:${threadId}`,
  /** The Captain's wake for a crew start that made no thread, claimed before it is sent. */
  startLost: (startId: string) => `start-lost:${startId}`,
  /** A crew failure read and judged not to need a fallback, at the thread's last update. */
  noFallback: (threadId: string, updatedAt: number) => `nofallback:${threadId}:${updatedAt}`,
  askPush: (askId: string) => `push:ask:${askId}`,
  answerPush: (askId: string) => `push:answer:${askId}`,
  undeliverablePush: (commentId: string) => `push:undeliverable:${commentId}`,
  /** Later and Skip on a banner row that has no ask: the row's own key. */
  blocked: (interactionId: string) => `blocked:${interactionId}`,
  /** The banner asked a crew thread to reopen this ended browser session. */
  reopenBrowser: (sessionId: string) => `reopen-browser:${sessionId}`,
  captainHealth: (captainId: string, since: number) => `health:${captainId}:${since}`,
  evidenceHealth: (commentId: string) => `health:evidence:${commentId}`,
  reportHealth: (commentId: string) => `health:report:${commentId}`,
  /** Images in this open item's text that the user's browser could not show. */
  imageHealth: (itemId: string) => `health:image:${itemId}`,
  answerHealth: (askId: string) => `health:answer:${askId}`,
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
  issueId?: string | null;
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

const askCols = (p = "") =>
  `${p}id, ${activeThread("asks")} AS captainId, ${p}linear_issue_key AS taskKey, ${p}linear_issue_id AS issueId, ${p}kind, ${p}head, ${p}verdict,
   ${p}ship_path AS shipPath, ${p}ship_data AS shipData, ${p}message_seq AS messageSeq,
   ${p}text, ${p}detail, ${p}options, ${p}option_details AS optionDetails,
   ${p}steps, ${p}step_progress AS stepProgress, ${p}asked_at AS askedAt,
   ${p}answer, ${p}feedback, ${p}answered_at AS answeredAt, ${p}answered_by AS answeredBy,
   ${p}dismissed_at AS dismissedAt, ${p}answer_delivered_at AS answerDeliveredAt,
   ${p}delivery_attempts AS deliveryAttempts, ${p}next_delivery_at AS nextDeliveryAt,
   ${p}snoozed_until AS snoozedUntil, ${p}skip_order AS skipOrder,
   ${p}link_url, ${p}link_label, ${p}link_bb_browser, ${p}browser_session`;

const ASK_COLS = askCols();

type RawAsk = Omit<
  Ask,
  "options" | "optionDetails" | "steps" | "stepProgress" | "link" | "browser"
> &
  ActionRecord & {
    options: string | null;
    optionDetails: string | null;
    steps: string | null;
    stepProgress: string | null;
  };

function toAsk({
  link_url,
  link_label,
  link_bb_browser,
  browser_session,
  options,
  optionDetails,
  steps,
  stepProgress,
  ...rest
}: RawAsk): Ask {
  return {
    ...rest,
    options: options === null ? [] : (JSON.parse(options) as string[]),
    ...actionOf({ link_url, link_label, link_bb_browser, browser_session }),
    optionDetails: optionDetails === null ? [] : (JSON.parse(optionDetails) as (string | null)[]),
    steps: parseColumn(steps, stepsSchema),
    stepProgress: parseColumn(stepProgress, stepProgressSchema),
    feedback: rest.feedback ?? null,
    dismissedAt: rest.dismissedAt ?? null,
  };
}

const OPEN_SECRET_STEP_WHERE = `WHERE captain_id = ? AND answer IS NULL AND steps IS NOT NULL
  AND steps LIKE '%"kind":"secret"%'`;

export const OPEN_SECRET_STEP_ASKS_SQL = `SELECT ${ASK_COLS} FROM asks ${OPEN_SECRET_STEP_WHERE} ORDER BY asked_at, rowid`;
export const HAS_OPEN_SECRET_STEP_SQL = `SELECT 1 AS one FROM asks ${OPEN_SECRET_STEP_WHERE} LIMIT 1`;

/** The newest dismissed ask matching captain, kind, task and `column`; see `findDismissedAsk`. */
export const dismissedAskSql = (column: "text" | "head") =>
  `SELECT ${ASK_COLS} FROM asks WHERE ${visibleReference} AND dismissed_at IS NOT NULL AND captain_id = ? AND kind = ?
     AND linear_issue_id IS ? AND ${column} = ? ORDER BY dismissed_at DESC, rowid DESC LIMIT 1`;

export type OpenAskInput = Pick<
  Ask,
  "captainId" | "issueId" | "taskKey" | "kind" | "text" | "detail" | "options" | "askedAt"
> &
  Partial<
    Pick<
      Ask,
      "head" | "verdict" | "shipPath" | "shipData" | "link" | "browser" | "optionDetails" | "steps"
    >
  >;

/** Allocate the next monotonically increasing prefixed id (`a1`, `n1`, ...) inside a transaction. */
export function nextPrefixedId(db: Database, table: "asks" | "notes", prefix: "a" | "n"): string {
  const { last } = db
    .prepare<[], { last: number | null }>(
      `SELECT MAX(CAST(substr(id, 2) AS INTEGER)) AS last FROM ${table}`,
    )
    .get() ?? { last: null };
  return `${prefix}${(last ?? 0) + 1}`;
}

export function asksTables(db: Database) {
  const { run, get, all, owner } = sqlOps(db);
  const visible = visibleReference;
  const from = `SELECT ${ASK_COLS} FROM asks WHERE ${visible}`;
  const byIdSql = `${from} AND id = ?`;
  const whereOpen = `WHERE ${visible} AND id = ? AND answer IS NULL`;
  const listAsks = (sql: string, params: unknown[]) => all<RawAsk>(sql, params).map(toAsk);
  const oneAsk = (sql: string, params: unknown[]): Ask | null => {
    const row = get<RawAsk>(sql, params);
    return row === undefined ? null : toAsk(row);
  };

  return {
    ask: (id: string): Ask | null => oneAsk(byIdSql, [id.trim().toLowerCase()]),
    asksOf: (captainId: string, filter: { open?: boolean } = {}): Ask[] =>
      listAsks(
        `${from} AND captain_id = ?${filter.open === true ? " AND answer IS NULL" : ""} ORDER BY asked_at, rowid`,
        [owner(captainId)],
      ),
    openSecretStepAsks: (captainId: string): Ask[] =>
      listAsks(
        `SELECT ${ASK_COLS} FROM asks ${OPEN_SECRET_STEP_WHERE} AND ${visible} ORDER BY asked_at,rowid`,
        [owner(captainId)],
      ),
    hasOpenSecretStep: (captainId: string): boolean =>
      get(`SELECT 1 AS one FROM asks ${OPEN_SECRET_STEP_WHERE} AND ${visible} LIMIT 1`, [
        owner(captainId),
      ]) !== undefined,
    pendingAsksOf: (captainId: string): Ask[] =>
      listAsks(
        `${from} AND captain_id = ? AND (answer IS NULL OR answer_delivered_at IS NULL) ORDER BY asked_at, rowid`,
        [owner(captainId)],
      ),
    openAsksOnTask: (taskKey: string): Ask[] =>
      listAsks(`${from} AND linear_issue_id = ? AND answer IS NULL ORDER BY asked_at, rowid`, [
        taskKey,
      ]),
    /** The open asks with this kind and text, on any task. */
    openAskIds: (captainId: string, kind: AskKind, text: string): string[] =>
      all<{ id: string }>(
        `SELECT id FROM asks WHERE ${visible} AND captain_id = ? AND kind = ? AND text = ? AND answer IS NULL`,
        [owner(captainId), kind, text],
      ).map(({ id }) => id),
    findOpenAsk: (
      captainId: string,
      kind: AskKind,
      taskKey: string | null,
      text: string,
    ): Ask | null =>
      oneAsk(
        `${from} AND captain_id = ? AND kind = ? AND linear_issue_id IS ? AND text = ? AND answer IS NULL ORDER BY rowid LIMIT 1`,
        [owner(captainId), kind, taskKey, text],
      ),
    findShipAskForHead: (
      captainId: string,
      taskKey: string,
      head: string,
      verdict: ShipVerdict,
      matches: (ask: Ask) => boolean = () => true,
    ): Ask | null =>
      listAsks(
        `${from} AND captain_id = ? AND kind = 'ship' AND linear_issue_id = ? AND head = ? AND verdict = ? AND (answer IS NULL OR TRIM(answer, ${ANSWER_TRIM_SQL}) IN ('Ship', 'Merge')) ORDER BY CASE WHEN answer IS NULL THEN 0 ELSE 1 END, rowid`,
        [owner(captainId), taskKey, head, verdict],
      ).find(matches) ?? null,
    shipSnapshotsAt(
      captainId: string,
      heads: ReadonlyMap<string, string>,
    ): Map<string, { data: string | null; answer: string | null }> {
      const found = new Map<string, { data: string | null; answer: string | null }>();
      if (heads.size === 0) return found;
      const rows = all<{
        task_key: string;
        head: string | null;
        ship_data: string | null;
        answer: string | null;
      }>(
        `SELECT linear_issue_id AS task_key, head, ship_data, answer FROM asks WHERE ${visible} AND captain_id = ? AND kind = 'ship' AND (answer IS NULL OR answer <> ?) AND linear_issue_id ${IN_IDS} ORDER BY asked_at DESC, rowid DESC`,
        [owner(captainId), SUPERSEDED_ANSWER, idList([...heads.keys()])],
      );
      for (const row of rows)
        if (!found.has(row.task_key) && row.head?.toLowerCase() === heads.get(row.task_key))
          found.set(row.task_key, { data: row.ship_data, answer: row.answer });
      return found;
    },
    openAsk(a: OpenAskInput): Ask {
      if (Boolean(a.taskKey) !== Boolean(a.issueId))
        throw new Error("An ask on a task needs an issue UUID and identifier");
      return db.transaction(() => {
        const id = nextPrefixedId(db, "asks", "a");
        const details = (a.optionDetails ?? []).some((d) => d !== null)
          ? JSON.stringify(a.optionDetails)
          : null;
        run(
          `INSERT INTO asks (id, captain_id, linear_issue_key, linear_issue_id, kind, head, verdict, ship_path, ship_data, text, detail, options, option_details, asked_at,
             link_url, link_label, link_bb_browser, browser_session, steps)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            owner(a.captainId),
            a.taskKey,
            a.issueId ?? null,
            a.kind,
            a.head ?? null,
            a.verdict ?? null,
            a.shipPath ?? null,
            a.shipData ?? null,
            a.text,
            a.detail,
            a.options.length === 0 ? null : JSON.stringify(a.options),
            details,
            a.askedAt,
            ...actionColumns({ link: a.link ?? null, browser: a.browser ?? null }),
            a.steps == null ? null : JSON.stringify(a.steps),
          ],
        );
        return oneAsk(byIdSql, [id])!;
      })();
    },
    askHoldingInteraction(interaction: string, askId: string, index: number): string | null {
      const rows = all<{ id: string; step_progress: string }>(
        `SELECT id, step_progress FROM asks WHERE ${visible} AND steps IS NOT NULL AND instr(step_progress, ?) > 0`,
        [`"interaction":${JSON.stringify(interaction)}`],
      );
      for (const row of rows) {
        const at = (parseColumn(row.step_progress, stepProgressSchema)?.bindings ?? []).findIndex(
          (b, step) => b?.interaction === interaction && !(row.id === askId && step === index),
        );
        if (at !== -1) return `step ${at + 1} of ${row.id}`;
      }
      return null;
    },
    updateStepProgress(
      id: string,
      change: (ask: Ask) => StepProgress | null,
    ): { progress: StepProgress | null; changed: boolean } | null {
      const readSql = `${from} AND id = ? AND answer IS NULL AND steps IS NOT NULL`;
      const writeSql = `UPDATE asks SET step_progress = ? ${whereOpen} AND step_progress IS ?`;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const row = get<RawAsk>(readSql, [id]);
        if (row === undefined) return null;
        const ask = toAsk(row);
        const next = change(ask);
        if (next === null) return { progress: ask.stepProgress, changed: false };
        if (run(writeSql, [JSON.stringify(next), id, row.stepProgress]).changes > 0)
          return { progress: next, changed: true };
      }
      throw new Error(`the progress of ${id} kept changing; try again`);
    },
    setAskMessageSeqOnce: (id: string, messageSeq: number): boolean =>
      run(`UPDATE asks SET message_seq = ? WHERE ${visible} AND id = ? AND message_seq IS NULL`, [
        messageSeq,
        id,
      ]).changes > 0,
    ...answerWrites(db, run, visible, whereOpen),
    undeliveredAnswers: (maxAttempts?: number): Ask[] =>
      listAsks(
        `SELECT ${askCols("asks.")} FROM asks JOIN captains ON captains.captain_id = asks.captain_id
         WHERE ${visible} AND captains.archived_at IS NULL AND asks.answer IS NOT NULL
           AND asks.answer_delivered_at IS NULL AND asks.delivery_attempts < ?
         ORDER BY asks.answered_at, asks.rowid`,
        [maxAttempts ?? Number.MAX_SAFE_INTEGER],
      ),
    deferAsk(id: string, d: Partial<Defer>): void {
      run(
        `UPDATE asks SET snoozed_until = CASE WHEN ? THEN NULL ELSE COALESCE(?, snoozed_until) END,
           skip_order = COALESCE(?, skip_order) WHERE ${visible} AND id = ?`,
        [d.snoozedUntil === null ? 1 : 0, d.snoozedUntil ?? null, d.skipOrder ?? null, id],
      );
    },
    findDismissedAsk(
      captainId: string,
      kind: AskKind,
      taskKey: string | null,
      match: { text: string } | { head: string },
    ): Ask | null {
      const [column, value] =
        "head" in match ? (["head", match.head] as const) : (["text", match.text] as const);
      return oneAsk(dismissedAskSql(column), [owner(captainId), kind, taskKey, value]);
    },
    dismissAsk: (id: string, at: number): boolean =>
      run(
        `UPDATE asks SET answer = ?, feedback = NULL, answered_by = 'user', answered_at = ?, dismissed_at = ? ${whereOpen}`,
        [DISMISSED_ANSWER, at, at, id],
      ).changes === 1,
  };
}

function answerWrites(
  db: Database,
  run: ReturnType<typeof sqlOps>["run"],
  visible: string,
  whereOpen: string,
) {
  return {
    /** Record an answer. Maintenance holds its task comment, queued here with it, for later. */
    answerAsk: db.transaction(
      (
        id: string,
        answer: string,
        by: Answerer,
        at: number,
        options?: { delivered?: boolean; feedback?: string | null },
      ): boolean => {
        const answered =
          run(
            `UPDATE asks SET answer = ?, feedback = ?, answered_by = ?, answered_at = ?,
               answer_delivered_at = COALESCE(answer_delivered_at, ?) ${whereOpen}`,
            [
              answer,
              options?.feedback ?? null,
              by,
              at,
              options?.delivered === true ? at : null,
              id,
            ],
          ).changes === 1;
        if (answered)
          run(
            `INSERT OR IGNORE INTO held_answer_comments SELECT id FROM asks
             WHERE id = ? AND (task_key IS NOT NULL OR linear_issue_id IS NOT NULL)
               AND (SELECT enabled FROM captain_maintenance) = 1`,
            [id],
          );
        return answered;
      },
    ),
    markAnswerDelivered(id: string, at: number): void {
      run(
        `UPDATE asks SET answer_delivered_at = ? WHERE ${visible} AND id = ? AND answer_delivered_at IS NULL`,
        [at, id],
      );
    },
    claimAnswerAttempt: (id: string, attempts: number, nextAt: number): boolean =>
      run(
        `UPDATE asks SET delivery_attempts = delivery_attempts + 1, next_delivery_at = ?
         WHERE ${visible} AND id = ? AND delivery_attempts = ? AND answer IS NOT NULL AND answer_delivered_at IS NULL`,
        [nextAt, id, attempts],
      ).changes === 1,
  };
}

export function noticesTables(db: Database) {
  const { run, get, all, owner } = sqlOps(db);
  function noticeKey(key: string) {
    // A Captain's own notices are kept under its id, so they stay its own when it moves.
    const own = /^(health:|default-routine:)((?:thr|cap)_[^:]+)(:.*)$/u.exec(key);
    if (own) return `${own[1]}${owner(own[2]!)}${own[3]}`;
    const match = /^(health:report:|health:evidence:|push:undeliverable:)(.+)$/u.exec(key);
    if (!match) return key;
    return (
      get<{ key: string }>("SELECT key FROM notices WHERE linear_comment_id=? AND key LIKE ?", [
        match[2]!,
        match[1] + "%",
      ])?.key ?? "native:" + key
    );
  }
  const noticeCol = (col: "sent_at" | "first_seen", key: string): number | null =>
    get<{ v: number | null }>(`SELECT ${col} AS v FROM notices WHERE key = ?`, [noticeKey(key)])
      ?.v ?? null;
  const upsertNoticeCol = (col: "sent_at" | "dismissed_at", key: string, at: number): void => {
    run(
      `INSERT INTO notices (key, first_seen, ${col}) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET ${col} = excluded.${col}`,
      [noticeKey(key), at, at],
    );
  };
  const noticeSentAt = (key: string) => noticeCol("sent_at", key);
  const markNoticeSent = (key: string, at: number) => upsertNoticeCol("sent_at", key, at);

  return {
    /** When a once-only notice was sent, or null when it never was. */
    noticeSentAt,
    markNoticeSent,
    /** When a notice's condition was first seen: recorded once, then only read. */
    noticeFirstSeen(key: string, at: number): number {
      run("INSERT INTO notices (key, first_seen) VALUES (?, ?) ON CONFLICT (key) DO NOTHING", [
        noticeKey(key),
        at,
      ]);
      return noticeCol("first_seen", key) ?? at;
    },
    noticeTimes(keys: readonly string[]): Map<string, number> {
      const times = new Map<string, number>();
      if (keys.length === 0) return times;
      const lookup = new Map(keys.map((k) => [noticeKey(k), k]));
      for (const row of all<{ key: string; first_seen: number }>(
        `SELECT key, first_seen FROM notices WHERE key ${IN_IDS}`,
        [idList([...lookup.keys()])],
      ))
        times.set(lookup.get(row.key)!, row.first_seen);
      return times;
    },
    /** A notice's first-seen time without recording one. */
    noticeSeenAt: (key: string): number | null => noticeCol("first_seen", key),
    /**
     * Claim a once-only notice before sending it: true for the one caller that
     * set `sent_at`. A send that fails gives the claim back with `releaseNotice`.
     */
    claimNotice: (key: string, at: number): boolean =>
      run(
        `INSERT INTO notices (key, first_seen, sent_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET sent_at = excluded.sent_at WHERE notices.sent_at IS NULL`,
        [noticeKey(key), at, at],
      ).changes === 1,
    /** Drop a notice, so its condition is seen and sent afresh. */
    forgetNotice: (key: string): void => {
      run("DELETE FROM notices WHERE key = ?", [noticeKey(key)]);
    },
    releaseNotice: (key: string, claimedAt: number): void => {
      run("UPDATE notices SET sent_at = NULL WHERE key = ? AND sent_at = ?", [
        noticeKey(key),
        claimedAt,
      ]);
    },
    /**
     * Later or Skip on a banner row with no ask, kept in `notices` under the row's key;
     * a `snoozedUntil` of null unsnoozes it, an absent one keeps it.
     */
    deferNotice(key: string, at: number, d: Partial<Defer>): void {
      run(
        `INSERT INTO notices (key, first_seen, snoozed_until, skip_order) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET
           snoozed_until = CASE WHEN ? THEN NULL ELSE COALESCE(excluded.snoozed_until, notices.snoozed_until) END,
           skip_order = COALESCE(excluded.skip_order, notices.skip_order)`,
        [
          noticeKey(key),
          at,
          d.snoozedUntil ?? null,
          d.skipOrder ?? null,
          d.snoozedUntil === null ? 1 : 0,
        ],
      );
    },
    /**
     * Dismiss on a banner row with no ask: hide it. A crew row's key is its
     * interaction id, so a new request shows; a health row's key names its
     * condition. Nothing else about the row changes.
     */
    dismissNotice: (key: string, at: number): void => upsertNoticeCol("dismissed_at", key, at),
    /** Whether the user dismissed this row. */
    noticeDismissed: (key: string): boolean =>
      get("SELECT 1 AS one FROM notices WHERE key = ? AND dismissed_at IS NOT NULL", [
        noticeKey(key),
      ]) !== undefined,
    noticeDefer(key: string): Defer {
      const row = get<{ snoozed_until: number | null; skip_order: number | null }>(
        "SELECT snoozed_until, skip_order FROM notices WHERE key = ?",
        [noticeKey(key)],
      );
      return { snoozedUntil: row?.snoozed_until ?? null, skipOrder: row?.skip_order ?? null };
    },
    /** Forget an unsent notice, so its clock starts again the next time its condition is seen. */
    clearUnsentNotices(keys: readonly string[]): void {
      if (keys.length > 0)
        run(`DELETE FROM notices WHERE key ${IN_IDS} AND sent_at IS NULL`, [
          idList(keys.map(noticeKey)),
        ]);
    },
    /** Whether one built-in default routine was seeded for a Captain: a `notices` marker. */
    defaultRoutineSeeded: (captainId: string, key: string): boolean =>
      noticeSentAt(NOTICE.defaultRoutine(captainId, key)) !== null,
    markDefaultRoutineSeeded: (captainId: string, key: string, at: number): void =>
      markNoticeSent(NOTICE.defaultRoutine(captainId, key), at),
  };
}
