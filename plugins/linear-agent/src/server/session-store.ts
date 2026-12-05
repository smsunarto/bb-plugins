/**
 * The session half of the plugin's SQLite state: the work queue over the
 * webhook event log, one row per Linear agent session with its bb thread, and
 * the Hookdeck replay bookkeeping. Every statement is synchronous, so a row is
 * durable when the call returns. Migrations live in store.ts.
 */
import type { Database } from "./store.ts";

/**
 * `new`: recorded, no thread yet. `starting`: a spawn is in flight; a restart
 * that finds a session here looks for its thread before spawning again.
 * `running`: the thread exists and is mirrored. `ended`: the thread was
 * archived or deleted. `failed`: no thread could start; the session got an
 * `error`. `expired`: processed after the stale horizon; it got an `error`.
 */
export type SessionState = "new" | "starting" | "running" | "ended" | "failed" | "expired";

export interface SessionRow {
  sessionId: string;
  organizationId: string;
  eventSeq: number;
  webhookTimestamp: number;
  issueId: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  teamKey: string | null;
  sessionUrl: string | null;
  state: SessionState;
  ackAt: number | null;
  ackLagMs: number | null;
  projectId: string | null;
  threadId: string | null;
  environmentId: string | null;
  threadUrl: string | null;
  linksSet: boolean;
  issueChecked: boolean;
  prUrl: string | null;
  /** The last thread event the mirror read. */
  cursorSeq: number;
  /** `cursorSeq` when the last `response` or `error` went out: a turn ends once. */
  answeredSeq: number;
  lastActivityAt: number | null;
  lastActivityType: string | null;
  activityCount: number;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

interface RawSessionRow extends Omit<SessionRow, "linksSet" | "issueChecked"> {
  linksSet: number;
  issueChecked: number;
}

const SESSION_COLUMNS = `session_id AS sessionId, organization_id AS organizationId,
  event_seq AS eventSeq, webhook_timestamp AS webhookTimestamp, issue_id AS issueId,
  issue_identifier AS issueIdentifier, issue_title AS issueTitle, team_key AS teamKey,
  session_url AS sessionUrl, state, ack_at AS ackAt, ack_lag_ms AS ackLagMs,
  project_id AS projectId, thread_id AS threadId, environment_id AS environmentId,
  thread_url AS threadUrl, links_set AS linksSet, issue_checked AS issueChecked,
  pr_url AS prUrl, cursor_seq AS cursorSeq, answered_seq AS answeredSeq,
  last_activity_at AS lastActivityAt, last_activity_type AS lastActivityType,
  activity_count AS activityCount, error, created_at AS createdAt, updated_at AS updatedAt`;

const toSession = (row: RawSessionRow): SessionRow => ({
  ...row,
  linksSet: row.linksSet === 1,
  issueChecked: row.issueChecked === 1,
});

/** A logged webhook event the worker still has to process. */
export interface PendingEvent {
  seq: number;
  type: string;
  action: string | null;
  organizationId: string | null;
  agentSessionId: string | null;
  webhookTimestamp: number;
  receivedAt: number;
  payload: string;
  attempts: number;
}

export interface NewSession {
  sessionId: string;
  organizationId: string;
  eventSeq: number;
  webhookTimestamp: number;
  issueId: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  teamKey: string | null;
  sessionUrl: string | null;
}

/** Columns a step may set on a session; `updated_at` always moves. */
export type SessionPatch = Partial<{
  state: SessionState;
  ackAt: number;
  ackLagMs: number;
  projectId: string;
  threadId: string;
  environmentId: string;
  threadUrl: string;
  linksSet: boolean;
  issueChecked: boolean;
  prUrl: string;
  cursorSeq: number;
  answeredSeq: number;
  error: string | null;
}>;

const PATCH_COLUMNS: Record<keyof SessionPatch, string> = {
  state: "state",
  ackAt: "ack_at",
  ackLagMs: "ack_lag_ms",
  projectId: "project_id",
  threadId: "thread_id",
  environmentId: "environment_id",
  threadUrl: "thread_url",
  linksSet: "links_set",
  issueChecked: "issue_checked",
  prUrl: "pr_url",
  cursorSeq: "cursor_seq",
  answeredSeq: "answered_seq",
  error: "error",
};

export function sessionQueries(db: () => Database) {
  return {
    /**
     * Events still to process whose retry time has come, oldest first.
     * `exclude` holds the seqs already in flight.
     */
    pendingEvents(now: number, limit: number): PendingEvent[] {
      return db()
        .prepare(
          `SELECT seq, type, action, organization_id AS organizationId,
            agent_session_id AS agentSessionId, webhook_timestamp AS webhookTimestamp,
            received_at AS receivedAt, payload, process_attempts AS attempts
          FROM webhook_events
          WHERE processed_at IS NULL AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
          ORDER BY seq LIMIT ?`,
        )
        .all(now, limit) as PendingEvent[];
    },

    /** When the next deferred event is due, or null when none waits. */
    nextEventRetryAt(): number | null {
      const row = db()
        .prepare(
          `SELECT MIN(next_attempt_at) AS at FROM webhook_events
          WHERE processed_at IS NULL AND next_attempt_at IS NOT NULL`,
        )
        .get() as { at: number | null };
      return row.at;
    },

    finishEvent(seq: number, outcome: string, now: number, error: string | null = null): void {
      db()
        .prepare(
          `UPDATE webhook_events SET processed_at = ?, process_outcome = ?, process_error = ?,
            next_attempt_at = NULL WHERE seq = ?`,
        )
        .run(now, outcome, error, seq);
    },

    deferEvent(seq: number, nextAttemptAt: number, error: string): void {
      db()
        .prepare(
          `UPDATE webhook_events SET process_attempts = process_attempts + 1,
            next_attempt_at = ?, process_error = ? WHERE seq = ?`,
        )
        .run(nextAttemptAt, error, seq);
    },

    /** Records a session the first time any event names it. Returns false when it already existed. */
    insertSession(session: NewSession, now: number): boolean {
      const result = db()
        .prepare(
          `INSERT INTO agent_sessions (
            session_id, organization_id, event_seq, webhook_timestamp, issue_id,
            issue_identifier, issue_title, team_key, session_url, state, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?, ?)
          ON CONFLICT (session_id) DO NOTHING`,
        )
        .run(
          session.sessionId,
          session.organizationId,
          session.eventSeq,
          session.webhookTimestamp,
          session.issueId,
          session.issueIdentifier,
          session.issueTitle,
          session.teamKey,
          session.sessionUrl,
          now,
          now,
        );
      return result.changes === 1;
    },

    session(sessionId: string): SessionRow | null {
      const row = db()
        .prepare(`SELECT ${SESSION_COLUMNS} FROM agent_sessions WHERE session_id = ?`)
        .get(sessionId) as RawSessionRow | undefined;
      return row === undefined ? null : toSession(row);
    },

    sessionByThread(threadId: string): SessionRow | null {
      const row = db()
        .prepare(`SELECT ${SESSION_COLUMNS} FROM agent_sessions WHERE thread_id = ?`)
        .get(threadId) as RawSessionRow | undefined;
      return row === undefined ? null : toSession(row);
    },

    /** Sessions in any of `states`, newest first. */
    sessionsIn(states: readonly SessionState[], limit = 500): SessionRow[] {
      const marks = states.map(() => "?").join(", ");
      return (
        db()
          .prepare(
            `SELECT ${SESSION_COLUMNS} FROM agent_sessions WHERE state IN (${marks})
            ORDER BY created_at DESC LIMIT ?`,
          )
          .all(...states, limit) as RawSessionRow[]
      ).map(toSession);
    },

    recentSessions(limit: number): SessionRow[] {
      return (
        db()
          .prepare(`SELECT ${SESSION_COLUMNS} FROM agent_sessions ORDER BY created_at DESC LIMIT ?`)
          .all(limit) as RawSessionRow[]
      ).map(toSession);
    },

    /** Applies `patch`. With `whenState`, only while the row is in that state; returns whether it changed. */
    patchSession(
      sessionId: string,
      patch: SessionPatch,
      now: number,
      whenState?: SessionState,
    ): boolean {
      const entries = Object.entries(patch).filter(([, value]) => value !== undefined) as Array<
        [keyof SessionPatch, string | number | boolean | null]
      >;
      const sets = entries.map(([key]) => `${PATCH_COLUMNS[key]} = ?`);
      const values = entries.map(([, value]) =>
        typeof value === "boolean" ? (value ? 1 : 0) : value,
      );
      const guard = whenState === undefined ? "" : " AND state = ?";
      const result = db()
        .prepare(
          `UPDATE agent_sessions SET ${[...sets, "updated_at = ?"].join(", ")}
          WHERE session_id = ?${guard}`,
        )
        .run(...values, now, sessionId, ...(whenState === undefined ? [] : [whenState]));
      return result.changes === 1;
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

    /** Whether a Hookdeck request was already checked for a replay. */
    replayChecked(requestId: string): boolean {
      return (
        db().prepare(`SELECT 1 FROM hookdeck_replays WHERE request_id = ?`).get(requestId) !==
        undefined
      );
    },

    recordReplay(requestId: string, outcome: "retried" | "nothing-to-retry", now: number): void {
      db()
        .prepare(
          `INSERT INTO hookdeck_replays (request_id, outcome, checked_at) VALUES (?, ?, ?)
          ON CONFLICT (request_id) DO NOTHING`,
        )
        .run(requestId, outcome, now);
    },

    replayCount(outcome: "retried" | "nothing-to-retry"): number {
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
