/**
 * The session half of the plugin's SQLite state: the ingest queue over the
 * webhook event log, one row per Linear agent session, each session's
 * activity outbox, and the Hookdeck replay bookkeeping. Every statement is
 * synchronous, so a row is durable when the call returns. Migrations live in
 * store.ts.
 *
 * Three lanes (session-runtime.ts) work on a session row, each when its own
 * deadline column comes due:
 *
 * - `ack_due_at`: post the acknowledging `thought` (or the stale `error`).
 * - `start_due_at`: read the issue, spawn or adopt the thread, link it, move
 *   the issue. Set once the acknowledgement is out.
 * - `mirror_due_at`: read the thread's new events into the outbox and post
 *   the outbox to Linear.
 */
import type { Database } from "./store.ts";

/**
 * `new`: recorded, no thread yet. `starting`: a spawn is in flight; a restart
 * that finds a session here looks for its thread before spawning again.
 * `running`: the thread exists and is mirrored. `ended`: the thread was
 * archived or deleted. `failed`: no thread could start, or the session could
 * not be acknowledged. `expired`: past the stale horizon before work started.
 */
export type SessionState = "new" | "starting" | "running" | "ended" | "failed" | "expired";

/** States whose session is still being worked on, for `status`. */
export const ACTIVE_STATES: readonly SessionState[] = ["new", "starting", "running"];

export type Lane = "ack" | "start" | "mirror";

/**
 * `none`: no turn read yet. `open`: a turn started. `done`: it completed and
 * its response is in the outbox. `failed`: it ended in an error that is in
 * the outbox (so a later "thread failed" adds no second one).
 */
export type TurnState = "none" | "open" | "done" | "failed";

const LANE_COLUMN: Record<Lane, string> = {
  ack: "ack_due_at",
  start: "start_due_at",
  mirror: "mirror_due_at",
};

export interface SessionRow {
  sessionId: string;
  organizationId: string;
  /** The `created` event, whose payload holds the prompt context and guidance. */
  eventSeq: number;
  webhookTimestamp: number;
  sessionUrl: string | null;
  issueId: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  /** The issue's team: from the webhook, replaced by the issue Linear returns. */
  teamKey: string | null;
  branchName: string | null;
  /** The issue was read from Linear and the fields above hold its answer. */
  issueRead: boolean;
  state: SessionState;
  ackAt: number | null;
  ackLagMs: number | null;
  ackAttempts: number;
  ackDueAt: number | null;
  startAttempts: number;
  startDueAt: number | null;
  projectId: string | null;
  threadId: string | null;
  environmentId: string | null;
  threadUrl: string | null;
  linksSet: boolean;
  issueChecked: boolean;
  prUrl: string | null;
  prCheckedAt: number | null;
  /** The last thread event read into the outbox. */
  cursorSeq: number;
  /** Bumped by every sign of new thread events; the pump is done at `pumpDoneGen`. */
  pumpGen: number;
  pumpDoneGen: number;
  /** The thread's current turn as the pump last read it. */
  turnState: TurnState;
  /** The current turn's last agent message, already redacted. */
  turnMessage: string | null;
  /** bb reported the thread failed; posted as an error if no turn says so. */
  failedText: string | null;
  mirrorDueAt: number | null;
  mirrorFailures: number;
  lastPostAt: number;
  lastActivityAt: number | null;
  lastActivityType: string | null;
  activityCount: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

const BOOLEAN_COLUMNS = ["issueRead", "linksSet", "issueChecked"] as const;
type RawSessionRow = Omit<SessionRow, (typeof BOOLEAN_COLUMNS)[number]> &
  Record<(typeof BOOLEAN_COLUMNS)[number], number>;

/** Every column, as `snake_case AS camelCase`. */
const COLUMNS: Record<keyof SessionRow, string> = {
  sessionId: "session_id",
  organizationId: "organization_id",
  eventSeq: "event_seq",
  webhookTimestamp: "webhook_timestamp",
  sessionUrl: "session_url",
  issueId: "issue_id",
  issueIdentifier: "issue_identifier",
  issueTitle: "issue_title",
  teamKey: "team_key",
  branchName: "branch_name",
  issueRead: "issue_read",
  state: "state",
  ackAt: "ack_at",
  ackLagMs: "ack_lag_ms",
  ackAttempts: "ack_attempts",
  ackDueAt: "ack_due_at",
  startAttempts: "start_attempts",
  startDueAt: "start_due_at",
  projectId: "project_id",
  threadId: "thread_id",
  environmentId: "environment_id",
  threadUrl: "thread_url",
  linksSet: "links_set",
  issueChecked: "issue_checked",
  prUrl: "pr_url",
  prCheckedAt: "pr_checked_at",
  cursorSeq: "cursor_seq",
  pumpGen: "pump_gen",
  pumpDoneGen: "pump_done_gen",
  turnState: "turn_state",
  turnMessage: "turn_message",
  failedText: "failed_text",
  mirrorDueAt: "mirror_due_at",
  mirrorFailures: "mirror_failures",
  lastPostAt: "last_post_at",
  lastActivityAt: "last_activity_at",
  lastActivityType: "last_activity_type",
  activityCount: "activity_count",
  error: "error",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const SELECT = `SELECT ${Object.entries(COLUMNS)
  .map(([name, column]) => `${column} AS ${name}`)
  .join(", ")} FROM agent_sessions`;

const toSession = (row: RawSessionRow): SessionRow => {
  const out = { ...row } as unknown as SessionRow;
  for (const key of BOOLEAN_COLUMNS) out[key] = row[key] === 1;
  return out;
};

/** A logged webhook event ingest has not handled yet. */
export interface PendingEvent {
  seq: number;
  type: string;
  action: string | null;
  organizationId: string | null;
  agentSessionId: string | null;
  payload: string;
}

export interface NewSession {
  sessionId: string;
  organizationId: string;
  eventSeq: number;
  webhookTimestamp: number;
  sessionUrl: string | null;
  issueId: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  teamKey: string | null;
}

/** Columns a step may set; `updated_at` always moves. */
export type SessionPatch = Partial<
  Omit<SessionRow, "sessionId" | "organizationId" | "eventSeq" | "createdAt" | "updatedAt">
>;

/** One activity for the outbox; `sourceKey` names the thread event it came from. */
export interface OutboxInsert {
  sourceKey: string;
  kind: "thought" | "action" | "response" | "error";
  ephemeral: boolean;
  /** The activity content, JSON. Redacted before it is stored. */
  content: string;
}

export interface OutboxRow extends OutboxInsert {
  id: number;
  /** Set when the row was claimed into a post: the post's stable key. */
  postKey: string | null;
}

/** What one page of thread events changes, written in one transaction. */
export interface PumpPage {
  rows: readonly OutboxInsert[];
  cursorSeq: number;
  turnState: TurnState;
  turnMessage: string | null;
  /** The pending failure was turned into an outbox row. */
  clearFailed: boolean;
}

export type ReplayOutcome = "retried" | "nothing-to-retry" | "unconfirmed" | "gave-up";

const sqlValue = (value: unknown) => (typeof value === "boolean" ? (value ? 1 : 0) : value);

/** The ingest queue over the webhook event log. */
function eventQueries(db: () => Database) {
  return {
    /** Logged events ingest has not handled, oldest first. */
    pendingEvents(limit: number): PendingEvent[] {
      return db()
        .prepare(
          `SELECT seq, type, action, organization_id AS organizationId,
            agent_session_id AS agentSessionId, payload
          FROM webhook_events WHERE processed_at IS NULL ORDER BY seq LIMIT ?`,
        )
        .all(limit) as PendingEvent[];
    },

    finishEvent(seq: number, outcome: string, now: number): void {
      db()
        .prepare(`UPDATE webhook_events SET processed_at = ?, process_outcome = ? WHERE seq = ?`)
        .run(now, outcome, seq);
    },

    eventPayload(seq: number): string | null {
      const row = db().prepare(`SELECT payload FROM webhook_events WHERE seq = ?`).get(seq) as
        | { payload: string }
        | undefined;
      return row?.payload ?? null;
    },
  };
}

/** Session rows and each lane's deadline. */
function sessionRows(db: () => Database) {
  const patch = (
    sessionId: string,
    changes: SessionPatch,
    now: number,
    whenState?: SessionState,
  ): boolean => {
    const entries = Object.entries(changes).filter(([, value]) => value !== undefined);
    const sets = entries.map(([key]) => `${COLUMNS[key as keyof SessionRow]} = ?`);
    const guard = whenState === undefined ? "" : " AND state = ?";
    const result = db()
      .prepare(`UPDATE agent_sessions SET ${[...sets, "updated_at = ?"].join(", ")}
        WHERE session_id = ?${guard}`)
      .run(
        ...entries.map(([, value]) => sqlValue(value) as string | number | null),
        now,
        sessionId,
        ...(whenState === undefined ? [] : [whenState]),
      );
    return result.changes === 1;
  };

  const rows = (sql: string, ...params: Array<string | number | null>): SessionRow[] =>
    (
      db()
        .prepare(sql)
        .all(...params) as RawSessionRow[]
    ).map(toSession);

  return {
    /**
     * Records a session the first time an event names it, due for its
     * acknowledgement now. Returns false when it already existed.
     */
    insertSession(session: NewSession, now: number): boolean {
      const result = db()
        .prepare(
          `INSERT INTO agent_sessions (
            session_id, organization_id, event_seq, webhook_timestamp, session_url, issue_id,
            issue_identifier, issue_title, team_key, state, ack_due_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?, ?)
          ON CONFLICT (session_id) DO NOTHING`,
        )
        .run(
          session.sessionId,
          session.organizationId,
          session.eventSeq,
          session.webhookTimestamp,
          session.sessionUrl,
          session.issueId,
          session.issueIdentifier,
          session.issueTitle,
          session.teamKey,
          now,
          now,
          now,
        );
      return result.changes === 1;
    },

    session(sessionId: string): SessionRow | null {
      return rows(`${SELECT} WHERE session_id = ?`, sessionId)[0] ?? null;
    },

    sessionByThread(threadId: string): SessionRow | null {
      return rows(`${SELECT} WHERE thread_id = ?`, threadId)[0] ?? null;
    },

    /** Applies `changes`; with `whenState`, only while the row is in that state. Returns whether it changed. */
    patchSession: patch,

    /** Rows whose `lane` deadline has come, earliest first. */
    dueSessions(lane: Lane, now: number, limit: number): SessionRow[] {
      const column = LANE_COLUMN[lane];
      return rows(`${SELECT} WHERE ${column} <= ? ORDER BY ${column} LIMIT ?`, now, limit);
    },

    /** The earliest `lane` deadline still in the future, or null. Past ones are in flight or about to be. */
    nextDueAt(lane: Lane, now: number): number | null {
      const column = LANE_COLUMN[lane];
      const row = db()
        .prepare(`SELECT MIN(${column}) AS at FROM agent_sessions WHERE ${column} > ?`)
        .get(now) as { at: number | null };
      return row.at;
    },

    /** Every running session's thread: the threads whose bb events matter. */
    runningThreadIds(): string[] {
      return (
        db()
          .prepare(
            `SELECT thread_id AS id FROM agent_sessions WHERE state = 'running' AND thread_id IS NOT NULL`,
          )
          .all() as Array<{ id: string }>
      ).map((row) => row.id);
    },

    /** After a start: every running session reads its thread again and checks its status. */
    wakeAllRunning(now: number): number {
      return db()
        .prepare(
          `UPDATE agent_sessions SET pump_gen = pump_gen + 1, mirror_due_at = ?, updated_at = ?
          WHERE state = 'running'`,
        )
        .run(now, now).changes;
    },

    /** The thread has new events: pump the session now. */
    notePump(sessionId: string, now: number): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET pump_gen = pump_gen + 1,
            mirror_due_at = MIN(COALESCE(mirror_due_at, ?), ?) WHERE session_id = ?`,
        )
        .run(now, now, sessionId);
    },

    /** Notes an activity Linear accepted for the session. */
    recordActivity(sessionId: string, type: string, now: number): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET last_activity_at = ?, last_activity_type = ?,
            activity_count = activity_count + 1, updated_at = ? WHERE session_id = ?`,
        )
        .run(now, type, now, sessionId);
    },

    /** Recent acknowledgement lags, newest first, for `status`. */
    ackLags(limit: number): number[] {
      return (
        db()
          .prepare(
            `SELECT ack_lag_ms AS lag FROM agent_sessions WHERE ack_lag_ms IS NOT NULL
            ORDER BY ack_at DESC LIMIT ?`,
          )
          .all(limit) as Array<{ lag: number }>
      ).map((row) => row.lag);
    },

    /** Sessions for `status`: active ones first, then the rest, newest first within each. */
    statusSessions(limit: number): SessionRow[] {
      const marks = ACTIVE_STATES.map(() => "?").join(", ");
      return rows(
        `${SELECT} ORDER BY (state IN (${marks})) DESC, created_at DESC LIMIT ?`,
        ...ACTIVE_STATES,
        limit,
      );
    },

    /**
     * Sessions that may have a pull request to link, least recently checked
     * first, so every eligible session gets its turn.
     */
    prCandidates(now: number, windowMs: number, limit: number): SessionRow[] {
      return rows(
        `${SELECT} WHERE state IN ('running', 'ended') AND environment_id IS NOT NULL
          AND pr_url IS NULL AND updated_at >= ?
        ORDER BY pr_checked_at IS NOT NULL, pr_checked_at LIMIT ?`,
        now - windowMs,
        limit,
      );
    },

    markPrChecked(sessionIds: readonly string[], now: number): void {
      const conn = db();
      conn.transaction(() => {
        const mark = conn.prepare(
          `UPDATE agent_sessions SET pr_checked_at = ? WHERE session_id = ?`,
        );
        for (const id of sessionIds) mark.run(now, id);
      })();
    },
  };
}

/** Each session's outbox: written with the pump's cursor, claimed, then deleted once posted. */
function outboxQueries(db: () => Database) {
  return {
    /**
     * Writes one page's activities and moves the cursor past it, together, so
     * a crash never loses an activity the cursor already passed nor repeats
     * one: rows are keyed by their source event.
     */
    applyPumpPage(sessionId: string, page: PumpPage, now: number): void {
      const conn = db();
      conn.transaction(() => {
        const insert = conn.prepare(
          `INSERT INTO session_outbox (session_id, source_key, kind, ephemeral, content)
          VALUES (?, ?, ?, ?, ?) ON CONFLICT (session_id, source_key) DO NOTHING`,
        );
        for (const row of page.rows) {
          insert.run(sessionId, row.sourceKey, row.kind, row.ephemeral ? 1 : 0, row.content);
        }
        conn
          .prepare(
            `UPDATE agent_sessions SET cursor_seq = MAX(cursor_seq, ?), turn_state = ?,
              turn_message = ?, failed_text = CASE WHEN ? THEN NULL ELSE failed_text END,
              updated_at = ? WHERE session_id = ?`,
          )
          .run(
            page.cursorSeq,
            page.turnState,
            page.turnMessage,
            page.clearFailed ? 1 : 0,
            now,
            sessionId,
          );
      })();
    },

    /**
     * Queues one activity that did not come from a thread event (an error that
     * ends the session) and makes the session's poster due now.
     */
    enqueue(sessionId: string, row: OutboxInsert, now: number): void {
      const conn = db();
      conn.transaction(() => {
        conn
          .prepare(
            `INSERT INTO session_outbox (session_id, source_key, kind, ephemeral, content)
            VALUES (?, ?, ?, ?, ?) ON CONFLICT (session_id, source_key) DO NOTHING`,
          )
          .run(sessionId, row.sourceKey, row.kind, row.ephemeral ? 1 : 0, row.content);
        conn
          .prepare(
            `UPDATE agent_sessions SET mirror_due_at = MIN(COALESCE(mirror_due_at, ?), ?)
            WHERE session_id = ?`,
          )
          .run(now, now, sessionId);
      })();
    },

    /** The pump read everything up to `gen`; a later bump keeps it due. */
    finishPump(sessionId: string, gen: number): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET pump_done_gen = MAX(pump_done_gen, ?) WHERE session_id = ?`,
        )
        .run(gen, sessionId);
    },

    outbox(sessionId: string): OutboxRow[] {
      return (
        db()
          .prepare(
            `SELECT id, source_key AS sourceKey, kind, ephemeral, content, post_key AS postKey
            FROM session_outbox WHERE session_id = ? ORDER BY id`,
          )
          .all(sessionId) as Array<Omit<OutboxRow, "ephemeral"> & { ephemeral: number }>
      ).map((row) => Object.assign(row, { ephemeral: row.ephemeral === 1 }) as OutboxRow);
    },

    /**
     * Fixes the next post before it is sent: `claim` rows get `postKey`, and
     * `drop` rows (superseded ephemera) go. A retry after a crash sends the
     * same rows under the same key.
     */
    claimPost(
      sessionId: string,
      postKey: string,
      claim: readonly number[],
      drop: readonly number[],
    ) {
      const conn = db();
      conn.transaction(() => {
        const mark = conn.prepare(
          `UPDATE session_outbox SET post_key = ? WHERE session_id = ? AND id = ?`,
        );
        for (const id of claim) mark.run(postKey, sessionId, id);
        const remove = conn.prepare(`DELETE FROM session_outbox WHERE session_id = ? AND id = ?`);
        for (const id of drop) remove.run(sessionId, id);
      })();
    },

    /** Linear accepted (or permanently refused) the post: its rows go. */
    deletePost(sessionId: string, postKey: string): void {
      db()
        .prepare(`DELETE FROM session_outbox WHERE session_id = ? AND post_key = ?`)
        .run(sessionId, postKey);
    },
  };
}

/** Plugin-wide values and the Hookdeck replay's record. */
function metaQueries(db: () => Database) {
  return {
    meta(key: string): string | null {
      const row = db().prepare(`SELECT value FROM plugin_meta WHERE key = ?`).get(key) as
        | { value: string }
        | undefined;
      return row?.value ?? null;
    },

    setMeta(key: string, value: string): void {
      db()
        .prepare(
          `INSERT INTO plugin_meta (key, value) VALUES (?, ?)
          ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
        )
        .run(key, value);
    },

    /** The replay's record of a Hookdeck request, or null when it was never looked at. */
    replayRecord(requestId: string): { outcome: ReplayOutcome; attempts: number } | null {
      const row = db()
        .prepare(`SELECT outcome, attempts FROM hookdeck_replays WHERE request_id = ?`)
        .get(requestId) as { outcome: ReplayOutcome; attempts: number } | undefined;
      return row ?? null;
    },

    /** Records what a sweep did with a request; `unconfirmed` counts attempts. */
    recordReplay(requestId: string, outcome: ReplayOutcome, now: number): void {
      db()
        .prepare(
          `INSERT INTO hookdeck_replays (request_id, outcome, attempts, checked_at) VALUES (?, ?, 1, ?)
          ON CONFLICT (request_id) DO UPDATE SET outcome = excluded.outcome,
            attempts = attempts + 1, checked_at = excluded.checked_at`,
        )
        .run(requestId, outcome, now);
    },

    replayCount(outcome: ReplayOutcome): number {
      return (
        db()
          .prepare(`SELECT COUNT(*) AS n FROM hookdeck_replays WHERE outcome = ?`)
          .get(outcome) as {
          n: number;
        }
      ).n;
    },
  };
}

export function sessionQueries(db: () => Database) {
  return {
    ...eventQueries(db),
    ...sessionRows(db),
    ...outboxQueries(db),
    ...metaQueries(db),
  };
}
