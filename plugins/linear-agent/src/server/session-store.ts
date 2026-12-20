/**
 * The session half of the plugin's SQLite state: the ingest queue over the
 * webhook event log, one row per Linear agent session, and the Hookdeck
 * replay bookkeeping. Every statement is synchronous, so a row is durable when
 * the call returns. Migrations live in store.ts.
 *
 * Three lanes (session-runtime.ts) work on a session row, each when its own
 * deadline column comes due:
 *
 * - `ack_due_at`: post the acknowledging `thought` (or the stale `error`).
 * - `start_due_at`: read the issue, spawn or adopt the thread, link it, move
 *   the issue. Set once the acknowledgement is out.
 * - `mirror_due_at`: post the session's pending final activity, read the
 *   thread's new events, stream a step.
 * - `inbox_due_at`: pass a follow-up on (inbox.ts).
 * - `stop_due_at`: stop the thread (inbox.ts), never behind a send.
 * - `prompt_ack_due_at`: acknowledge a follow-up with a `thought`, needing
 *   nothing from bb (inbox.ts `acknowledgements`).
 *
 * What Linear must get exactly once (the acknowledgement, links, the issue
 * move, each turn's response or error) is recorded here before and after it
 * is sent. Streamed thoughts and steps are best effort and never stored.
 */
import type { Statement } from "better-sqlite3";
import type { RouteRule } from "./routing.ts";
import type { Database } from "./store.ts";

/**
 * `new`: recorded, no thread yet. `starting`: a spawn is in flight; a restart
 * that finds a session here looks for its thread before spawning again.
 * `running`: the thread exists and is mirrored. `ended`: the thread was
 * archived or deleted and its events are drained. `failed`: no thread could
 * start. `expired`: past the stale horizon before work started (bb was away,
 * or Linear refused the acknowledgement until then). `stopped`: a stop
 * arrived before the thread started, so none did.
 */
export type SessionState =
  | "new"
  | "starting"
  | "running"
  | "ended"
  | "failed"
  | "expired"
  | "stopped";

export type Lane = "ack" | "start" | "mirror" | "inbox" | "stop" | "promptAck";

/**
 * The thread's root turn as the mirror last read it. `none`: no turn read
 * yet. `open`: a turn started. `done`: it completed and its response was
 * recorded. `failed`: it ended in an error that was recorded (so a later
 * "thread failed" adds no second one).
 */
export type TurnState = "none" | "open" | "done" | "failed";

const LANE_COLUMN: Record<Lane, string> = {
  ack: "ack_due_at",
  start: "start_due_at",
  mirror: "mirror_due_at",
  inbox: "inbox_due_at",
  stop: "stop_due_at",
  promptAck: "prompt_ack_due_at",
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
  /** The issue's label names as JSON, from the issue read; null before it. */
  issueLabels: string | null;
  state: SessionState;
  ackAt: number | null;
  ackLagMs: number | null;
  ackAttempts: number;
  ackDueAt: number | null;
  startAttempts: number;
  startDueAt: number | null;
  projectId: string | null;
  /** The routing rule that chose `projectId` (routing.ts), and why, once one has. */
  routeRule: RouteRule | null;
  routeDetail: string | null;
  threadId: string | null;
  environmentId: string | null;
  threadUrl: string | null;
  linksSet: boolean;
  issueChecked: boolean;
  /** The pull request found for the session, recorded before it is linked. */
  prUrl: string | null;
  /** Linear has the `prUrl` link. */
  prLinked: boolean;
  prCheckedAt: number | null;
  /** The last thread event the mirror read. */
  cursorSeq: number;
  /** Bumped by every sign of new thread events; the pump is done at `pumpDoneGen`. */
  pumpGen: number;
  pumpDoneGen: number;
  /** The root turn the mirror is in (bb's `scope.turnId`), when bb gave one. */
  turnId: string | null;
  turnState: TurnState;
  /** The root turn's last agent message, already redacted. */
  turnMessage: string | null;
  turnMessageSeq: number | null;
  /** bb reported the thread failed; posted as an error if no turn says so. */
  failedText: string | null;
  /** bb archived or deleted the thread; the session ends once its events are drained. */
  threadGone: boolean;
  /**
   * The final activity (a turn's response or error, or the error that ends the
   * session) still to post, at most one: `finalKey` fixes its activity id.
   * The mirror reads no further events until it is posted.
   */
  finalKey: string | null;
  finalBody: string | null;
  finalDueAt: number | null;
  mirrorDueAt: number | null;
  inboxDueAt: number | null;
  stopDueAt: number | null;
  promptAckDueAt: number | null;
  /**
   * The Linear time of a stop: the mirror reads and posts nothing of the
   * thread until a follow-up written after it is sent (conversation-store.ts
   * `resumeAfterStop`).
   */
  stopAt: number | null;
  lastActivityAt: number | null;
  lastActivityType: string | null;
  activityCount: number;
  error: string | null;
  /** Who started the session: Linear (`created` event) or bb (`bb linear session start`). */
  origin: SessionOrigin;
  /**
   * When the session first answered (a final posted, or a stop owed its
   * response): no opening thought goes after it, even when a follow-up
   * restarts the work.
   */
  openingEndedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export type SessionOrigin = "linear" | "bb";

const BOOLEAN_COLUMNS = [
  "issueRead",
  "linksSet",
  "issueChecked",
  "threadGone",
  "prLinked",
] as const;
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
  issueLabels: "issue_labels",
  state: "state",
  ackAt: "ack_at",
  ackLagMs: "ack_lag_ms",
  ackAttempts: "ack_attempts",
  ackDueAt: "ack_due_at",
  startAttempts: "start_attempts",
  startDueAt: "start_due_at",
  projectId: "project_id",
  routeRule: "route_rule",
  routeDetail: "route_detail",
  threadId: "thread_id",
  environmentId: "environment_id",
  threadUrl: "thread_url",
  linksSet: "links_set",
  issueChecked: "issue_checked",
  prUrl: "pr_url",
  prLinked: "pr_linked",
  prCheckedAt: "pr_checked_at",
  cursorSeq: "cursor_seq",
  pumpGen: "pump_gen",
  pumpDoneGen: "pump_done_gen",
  turnId: "turn_id",
  turnState: "turn_state",
  turnMessage: "turn_message",
  turnMessageSeq: "turn_message_seq",
  failedText: "failed_text",
  threadGone: "thread_gone",
  finalKey: "final_key",
  finalBody: "final_body",
  finalDueAt: "final_due_at",
  mirrorDueAt: "mirror_due_at",
  inboxDueAt: "inbox_due_at",
  stopDueAt: "stop_due_at",
  promptAckDueAt: "prompt_ack_due_at",
  stopAt: "stop_at",
  lastActivityAt: "last_activity_at",
  lastActivityType: "last_activity_type",
  activityCount: "activity_count",
  error: "error",
  origin: "origin",
  openingEndedAt: "opening_ended_at",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const SELECT = `SELECT ${Object.entries(COLUMNS)
  .map(([name, column]) => `${column} AS ${name}`)
  .join(", ")} FROM agent_sessions`;

/** The mirror rechecks these fields around each asynchronous post. Keep the
 * turn message and pending final (up to 50,000 characters each) out of those reads. */
const MIRROR_FIELDS = [
  "issueIdentifier",
  "issueTitle",
  "sessionId",
  "organizationId",
  "threadId",
  "state",
  "threadGone",
  "stopAt",
  "finalKey",
  "pumpGen",
  "pumpDoneGen",
  "turnState",
  "turnId",
  "cursorSeq",
  "failedText",
  "lastActivityAt",
  "ackAt",
  "createdAt",
] as const;
export type MirrorStatus = Pick<SessionRow, (typeof MIRROR_FIELDS)[number]>;
const MIRROR_SELECT = `SELECT ${MIRROR_FIELDS.map((key) => `${COLUMNS[key]} AS ${key}`).join(", ")}
  FROM agent_sessions WHERE session_id = ?`;

export type IssueLink = Pick<SessionRow, "organizationId" | "issueId" | "issueTitle"> & {
  issueIdentifier: string;
};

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

/** A final activity to post exactly once: `key` fixes its id, `body` is its content as JSON. */
export interface FinalActivity {
  key: string;
  body: string;
}

/** What one read of thread events changes, written in one statement. */
export interface PumpPage {
  cursorSeq: number;
  turnId: string | null;
  turnState: TurnState;
  turnMessage: string | null;
  turnMessageSeq?: number | null;
  /** The root turn's end, recorded with the cursor that reached it. */
  final: FinalActivity | null;
  boundary?: number;
  /** bb's "thread failed" is answered (by `final`, or by a turn's error before it). */
  clearFailed: boolean;
}

/**
 * Whether `status` shows a session as still working: no thread yet, or a
 * running thread whose last activity is not its answer. `WORKING_SQL` is the
 * same test for ordering, so the list puts exactly these first.
 */
export const isWorking = (s: SessionRow) =>
  s.state === "new" ||
  s.state === "starting" ||
  (s.state === "running" &&
    (s.turnState === "open" ||
      s.finalKey !== null ||
      (s.lastActivityType !== "response" && s.lastActivityType !== "error")));
/**
 * The exactly-once writes Linear has not confirmed yet, read from the row:
 * each stays pending, retried with back-off, until Linear has it or the
 * session can no longer get it (the ack lane's stale horizon). A thread's
 * link and move stay owed after the thread is archived or deleted.
 */
/** The session's thread was started: it runs, or it ran and was archived or deleted. */
export const hasThread = (s: SessionRow) => s.state === "running" || s.state === "ended";

export function pendingWrites(s: SessionRow): string[] {
  const pending: string[] = [];
  // Owed until the ack lane posts or retires it (a session bb started whose
  // thread answered first; one a follow-up restarted after a stop).
  if (s.ackAt === null && s.ackDueAt !== null && (s.state === "new" || s.origin === "bb")) {
    pending.push("acknowledgement");
  }
  if (hasThread(s) && !s.linksSet) pending.push("thread link");
  if (hasThread(s) && !s.issueChecked) pending.push("issue move");
  if (s.finalBody !== null) {
    pending.push((JSON.parse(s.finalBody) as { type: string }).type);
  }
  if (s.prUrl !== null && !s.prLinked) pending.push("pull request link");
  return pending;
}

/** The session owes Linear a reply not yet in its final slot (conversation-store.ts). */
const OWES_REPLY_SQL = `EXISTS (SELECT 1 FROM session_replies r
  WHERE r.session_id = agent_sessions.session_id AND r.state = 'owed')`;
const WORKING_SQL = `(state IN ('new', 'starting') OR (state = 'running' AND (turn_state = 'open'
  OR final_key IS NOT NULL OR COALESCE(last_activity_type, '') NOT IN ('response', 'error'))))`;
/** `pendingWrites(s).length > 0`, for ordering: a session that owes Linear a write is listed first. */
const PENDING_SQL = `(final_key IS NOT NULL
  OR ((state = 'new' OR origin = 'bb') AND ack_at IS NULL AND ack_due_at IS NOT NULL)
  OR (state IN ('running', 'ended') AND (links_set = 0 OR issue_checked = 0))
  OR (pr_url IS NOT NULL AND pr_linked = 0))`;

/**
 * A session bb is creating on an issue for one of its threads
 * (outbound.ts): everything its row will hold, recorded before Linear
 * answers. While it exists, ingest holds every `created` webhook for the
 * issue; it is dropped once the create ends, however it ends.
 */
export interface SessionClaim {
  threadId: string;
  organizationId: string;
  issueId: string;
  issueIdentifier: string;
  issueTitle: string | null;
  teamKey: string | null;
  projectId: string;
  environmentId: string | null;
  threadUrl: string | null;
  /** The thread's last event seq when the claim was made: the mirror reads after it. */
  cursorSeq: number;
  createdAt: number;
}

export type ReplayOutcome =
  | "retried"
  | "nothing-to-retry"
  | "pending"
  | "unconfirmed"
  | "gave-up"
  | "expired";

export interface ReplayRecord {
  outcome: ReplayOutcome;
  attempts: number;
  nextAt: number | null;
  checkedAt: number;
}

const sqlValue = (value: unknown) => (typeof value === "boolean" ? (value ? 1 : 0) : value);

/** The ingest queue over the webhook event log. */
function eventQueries(db: () => Database) {
  return {
    /** Logged events ingest has not handled, oldest first, after `afterSeq`. */
    pendingEvents(limit: number, afterSeq = 0): PendingEvent[] {
      return db()
        .prepare(
          `SELECT seq, type, action, organization_id AS organizationId,
            agent_session_id AS agentSessionId, payload
          FROM webhook_events WHERE processed_at IS NULL AND seq > ? ORDER BY seq LIMIT ?`,
        )
        .all(afterSeq, limit) as PendingEvent[];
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

/**
 * Claims (`SessionClaim`): the create bb has in flight for one of its threads
 * (outbound.ts). A claim lives only while its `agentSessionCreateOnIssue`
 * call runs: the start drops it when the call ends however it ends, and the
 * scheduler drops every claim when it starts. While an issue has a claim,
 * ingest holds the issue's `created` webhooks (sessions.ts); no webhook ever
 * reads, consumes or deletes a claim.
 */
/** Why putClaim refused: the thread is taken, or another thread is creating on the issue. */
export type ClaimOutcome =
  | { ok: true }
  | { ok: false; reason: "thread-linked" | "thread-claimed" }
  | { ok: false; reason: "issue-claimed"; other: SessionClaim };

function claimRows(db: () => Database) {
  const claimColumns = `thread_id AS threadId, organization_id AS organizationId,
    issue_id AS issueId, issue_identifier AS issueIdentifier, issue_title AS issueTitle,
    team_key AS teamKey, project_id AS projectId, environment_id AS environmentId,
    thread_url AS threadUrl, cursor_seq AS cursorSeq, created_at AS createdAt`;

  return {
    /**
     * Records the create bb is about to make for `claim.threadId`, in one
     * transaction with the checks that make it the only one: the thread has
     * no session and no claim, and no other thread has a create in flight on
     * the issue.
     */
    putClaim(claim: SessionClaim): ClaimOutcome {
      const conn = db();
      return conn.transaction((): ClaimOutcome => {
        const linked = conn
          .prepare(`SELECT 1 FROM agent_sessions WHERE thread_id = ?`)
          .get(claim.threadId);
        if (linked !== undefined) return { ok: false, reason: "thread-linked" };
        const own = conn
          .prepare(`SELECT 1 FROM session_claims WHERE thread_id = ?`)
          .get(claim.threadId);
        if (own !== undefined) return { ok: false, reason: "thread-claimed" };
        const other = conn
          .prepare(
            `SELECT ${claimColumns} FROM session_claims WHERE organization_id = ? AND issue_id = ?
              LIMIT 1`,
          )
          .get(claim.organizationId, claim.issueId) as SessionClaim | undefined;
        if (other !== undefined) return { ok: false, reason: "issue-claimed", other };
        conn
          .prepare(
            `INSERT INTO session_claims (thread_id, organization_id, issue_id, issue_identifier,
              issue_title, team_key, project_id, environment_id, thread_url, cursor_seq, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            claim.threadId,
            claim.organizationId,
            claim.issueId,
            claim.issueIdentifier,
            claim.issueTitle,
            claim.teamKey,
            claim.projectId,
            claim.environmentId,
            claim.threadUrl,
            claim.cursorSeq,
            claim.createdAt,
          );
        return { ok: true };
      })();
    },

    claim(threadId: string): SessionClaim | null {
      return (
        (db()
          .prepare(`SELECT ${claimColumns} FROM session_claims WHERE thread_id = ?`)
          .get(threadId) as SessionClaim | undefined) ?? null
      );
    },

    /** Whether a create is in flight on the issue: ingest holds its `created` webhooks. */
    creatingOn(organizationId: string, issueId: string): boolean {
      return (
        db()
          .prepare(`SELECT 1 FROM session_claims WHERE organization_id = ? AND issue_id = ?`)
          .get(organizationId, issueId) !== undefined
      );
    },

    dropClaim(threadId: string): void {
      db().prepare(`DELETE FROM session_claims WHERE thread_id = ?`).run(threadId);
    },

    /**
     * Claims a previous run of the plugin left: their creates' outcome is
     * unknown, so nothing is held for them. Called once, when the plugin
     * starts and before it admits a start; never from a service that bb may
     * restart while a create runs.
     */
    dropAllClaims(): void {
      db().prepare(`DELETE FROM session_claims`).run();
    },

    /**
     * Records the session Linear created for a claim and removes the claim,
     * in one transaction. The row starts `running` on the claim's thread,
     * due for its first thought; the mirror reads after the claim's cursor.
     * Returns `exists` when the session was already recorded, and
     * `thread-taken`, changing nothing, when the thread is already linked to
     * another session.
     */
    insertOutboundSession(
      session: { sessionId: string; sessionUrl: string | null },
      claim: SessionClaim,
      now: number,
    ): "inserted" | "exists" | "thread-taken" {
      const conn = db();
      return conn.transaction(() => {
        const holder = conn
          .prepare(`SELECT session_id AS sessionId FROM agent_sessions WHERE thread_id = ?`)
          .get(claim.threadId) as { sessionId: string } | undefined;
        if (holder !== undefined && holder.sessionId !== session.sessionId) return "thread-taken";
        const result = conn
          .prepare(
            `INSERT INTO agent_sessions (
              session_id, organization_id, event_seq, webhook_timestamp, session_url, issue_id,
              issue_identifier, issue_title, team_key, state, origin, ack_due_at, project_id,
              thread_id, environment_id, thread_url, cursor_seq, created_at, updated_at
            ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, 'running', 'bb', ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (session_id) DO NOTHING`,
          )
          .run(
            session.sessionId,
            claim.organizationId,
            now,
            session.sessionUrl,
            claim.issueId,
            claim.issueIdentifier,
            claim.issueTitle,
            claim.teamKey,
            now,
            claim.projectId,
            claim.threadId,
            claim.environmentId,
            claim.threadUrl,
            claim.cursorSeq,
            now,
            now,
          );
        // A stop Linear sent before this answer found no row to silence: the
        // row starts silenced, before the thread is tracked.
        if (result.changes === 1) {
          conn
            .prepare(
              `UPDATE agent_sessions SET stop_at = (SELECT MAX(linear_at) FROM session_prompts
                WHERE session_id = ? AND kind = 'stop' AND status != 'done')
              WHERE session_id = ? AND EXISTS (SELECT 1 FROM session_prompts
                WHERE session_id = ? AND kind = 'stop' AND status != 'done')`,
            )
            .run(session.sessionId, session.sessionId, session.sessionId);
        }
        conn.prepare(`DELETE FROM session_claims WHERE thread_id = ?`).run(claim.threadId);
        return result.changes === 1 ? "inserted" : "exists";
      })();
    },
  };
}

/** Narrow reads for the scheduler, the mirror and the linked-issue card. */
function sessionLookups(read: (sql: string) => Statement) {
  return {
    mirrorStatus(sessionId: string): MirrorStatus | null {
      const row = read(MIRROR_SELECT).get(sessionId) as
        | Pick<RawSessionRow, keyof MirrorStatus>
        | undefined;
      return row === undefined ? null : { ...row, threadGone: row.threadGone === 1 };
    },

    runningMirror(threadId: string) {
      return read(`SELECT session_id AS sessionId, environment_id AS environmentId, cursor_seq AS cursorSeq
        FROM agent_sessions WHERE thread_id = ? AND state = 'running'`).get(threadId) as
        | Pick<SessionRow, "sessionId" | "environmentId" | "cursorSeq">
        | undefined;
    },

    /** The card needs the issue only, even while a large reply is pending. */
    issueLink(threadId: string): IssueLink | null {
      return (
        (read(`SELECT organization_id AS organizationId, issue_id AS issueId,
          issue_identifier AS issueIdentifier, issue_title AS issueTitle
        FROM agent_sessions WHERE thread_id = ? AND issue_identifier IS NOT NULL`).get(threadId) as
          | IssueLink
          | undefined) ?? null
      );
    },

    threadsOnIssue(organizationId: string, issueId: string): string[] {
      return (
        read(`SELECT thread_id AS id FROM agent_sessions
        WHERE organization_id = ? AND issue_id = ? AND thread_id IS NOT NULL`).all(
          organizationId,
          issueId,
        ) as Array<{ id: string }>
      ).map((row) => row.id);
    },

    /** Check for a stuck step without loading its turn message or pending final. */
    hasDeadline(sessionId: string, lane: Lane, deadline: number): boolean {
      return (
        read(`SELECT 1 FROM agent_sessions WHERE session_id = ? AND ${LANE_COLUMN[lane]} = ?`).get(
          sessionId,
          deadline,
        ) !== undefined
      );
    },

    /** The earliest `lane` deadline still in the future, or null. Past ones are in flight or about to be. */
    nextDueAt(lane: Lane, now: number): number | null {
      const column = LANE_COLUMN[lane];
      const row = read(`SELECT MIN(${column}) AS at FROM agent_sessions WHERE ${column} > ?`).get(
        now,
      ) as { at: number | null };
      return row.at;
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

  // Only the fixed SELECTs below (including six lane variants). Reuse their
  // compiled SQL, never their results, and only on the same bb storage handle.
  const reads = new Map<string, Statement>();
  const read = (sql: string) => {
    const conn = db();
    const cached = reads.get(sql);
    if (cached?.database === conn) return cached;
    const statement = conn.prepare(sql);
    reads.set(sql, statement);
    return statement;
  };
  const rows = (sql: string, ...params: Array<string | number | null>): SessionRow[] =>
    (read(sql).all(...params) as RawSessionRow[]).map(toSession);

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

    ...sessionLookups(read),

    /** Applies `changes`; with `whenState`, only while the row is in that state. Returns whether it changed. */
    patchSession: patch,

    /** Rows whose `lane` deadline has come, earliest first. */
    dueSessions(lane: Lane, now: number, limit: number): SessionRow[] {
      const column = LANE_COLUMN[lane];
      return rows(`${SELECT} WHERE ${column} <= ? ORDER BY ${column} LIMIT ?`, now, limit);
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

    /**
     * After a start: every running session reads its thread again and checks
     * its status, and every session with a final activity to post is due, its
     * back-off forgotten (access may have come back while bb was away).
     */
    wakeOnStart(now: number): number {
      const conn = db();
      return conn.transaction(() => {
        // The conversation's open prompts and acknowledgements are due now too.
        conn
          .prepare(
            `UPDATE session_prompts SET due_at = MIN(COALESCE(due_at, ?), ?),
              ack_due_at = MIN(ack_due_at, ?) WHERE status != 'done' OR ack_due_at IS NOT NULL`,
          )
          .run(now, now, now);
        conn
          .prepare(
            `UPDATE agent_sessions SET
              inbox_due_at = CASE WHEN EXISTS (SELECT 1 FROM session_prompts p WHERE
                p.session_id = agent_sessions.session_id AND p.status != 'done'
                AND p.kind = 'message') THEN ? END,
              stop_due_at = CASE WHEN EXISTS (SELECT 1 FROM session_prompts p WHERE
                p.session_id = agent_sessions.session_id AND p.status != 'done'
                AND p.kind = 'stop') THEN ? END,
              prompt_ack_due_at = CASE WHEN EXISTS (SELECT 1 FROM session_prompts p WHERE
                p.session_id = agent_sessions.session_id AND p.ack_due_at IS NOT NULL) THEN ? END
            WHERE session_id IN (SELECT session_id FROM session_prompts
              WHERE status != 'done' OR ack_due_at IS NOT NULL)`,
          )
          .run(now, now, now);
        return conn
          .prepare(
            `UPDATE agent_sessions SET pump_gen = pump_gen + (state = 'running'), mirror_due_at = ?,
              final_due_at = MIN(final_due_at, ?), updated_at = ?
            WHERE state = 'running' OR final_key IS NOT NULL OR ${OWES_REPLY_SQL}`,
          )
          .run(now, now, now).changes;
      })();
    },

    /** Running sessions: the ones a start finds mid-thread. */
    runningSessionIds(): string[] {
      return (
        db()
          .prepare(`SELECT session_id AS id FROM agent_sessions WHERE state = 'running'`)
          .all() as Array<{ id: string }>
      ).map((row) => row.id);
    },

    /**
     * Linear refused one of the session's exactly-once writes: `message` says
     * which and why. A failed or expired session keeps the reason it ended.
     */
    noteRefusal(sessionId: string, message: string): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET error = ?
          WHERE session_id = ? AND state NOT IN ('failed', 'expired')`,
        )
        .run(message, sessionId);
    },

    /** A write went through: with none left pending, a refusal recorded earlier is cleared. */
    noteWritten(sessionId: string): void {
      const session = rows(`${SELECT} WHERE session_id = ?`, sessionId)[0] ?? null;
      if (session === null || session.state === "failed" || session.state === "expired") return;
      if (session.error !== null && pendingWrites(session).length === 0) {
        db().prepare(`UPDATE agent_sessions SET error = NULL WHERE session_id = ?`).run(sessionId);
      }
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

    /**
     * Sessions for `status`: working ones (`isWorking`) and ones with a write
     * pending (`pendingWrites`) first, newest first within each.
     */
    statusSessions(limit: number): SessionRow[] {
      return rows(
        `${SELECT} ORDER BY (${WORKING_SQL} OR ${PENDING_SQL}) DESC, created_at DESC LIMIT ?`,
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

    /**
     * Sessions whose pull request was found and not linked yet, however old:
     * the lookup window applies only to finding one.
     */
    unlinkedPrs(limit: number): SessionRow[] {
      return rows(
        `${SELECT} WHERE pr_url IS NOT NULL AND pr_linked = 0 ORDER BY pr_checked_at LIMIT ?`,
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

/** The mirror's reads and each session's one pending final activity. */
function mirrorQueries(db: () => Database) {
  return {
    // Only successful session notes enter the queue. When two notes share
    // a sequence the last accepted one is the candidate for the final reply.
    saveNote(sessionId: string, seq: number, body: string) {
      db()
        .prepare("INSERT OR REPLACE INTO session_notes(session_id,seq,body) VALUES(?,?,?)")
        .run(sessionId, seq, body);
    },
    turnNote(sessionId: string, start: number, end: number): string | null {
      const row = db()
        .prepare(
          "SELECT body FROM session_notes WHERE session_id=? AND seq>=? AND seq<? ORDER BY seq DESC LIMIT 1",
        )
        .get(sessionId, start, end) as { body: string } | undefined;
      return row?.body ?? null;
    },

    /**
     * Moves the cursor past a read and records what it found, in one
     * transaction. A stop that landed while the page was read keeps its final.
     */
    pumpPage(sessionId: string, page: PumpPage, now: number): void {
      const conn = db();
      conn.transaction(() => {
        if (page.boundary)
          conn
            .prepare("DELETE FROM session_notes WHERE session_id=? AND seq<?")
            .run(sessionId, page.boundary);
        conn
          .prepare(
            `UPDATE agent_sessions SET cursor_seq = MAX(cursor_seq, ?), turn_id = ?, turn_state = ?,
            turn_message = ?, turn_message_seq = ?,
            failed_text = CASE WHEN ? THEN NULL ELSE failed_text END,
            final_key = CASE WHEN stop_at IS NULL THEN COALESCE(?, final_key) ELSE final_key END,
            final_body = CASE WHEN stop_at IS NULL THEN COALESCE(?, final_body) ELSE final_body END,
            final_due_at = CASE WHEN ? IS NULL OR stop_at IS NOT NULL THEN final_due_at ELSE ? END,
            updated_at = ?
          WHERE session_id = ?`,
          )
          .run(
            page.cursorSeq,
            page.turnId,
            page.turnState,
            page.turnMessage,
            page.turnMessageSeq ?? null,
            page.clearFailed ? 1 : 0,
            page.final?.key ?? null,
            page.final?.body ?? null,
            page.final?.key ?? null,
            now,
            now,
            sessionId,
          );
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

    /**
     * Ends the session with `state`, and records the error that tells Linear
     * why as its final activity (unless one is already pending), due now. A
     * session a stop ended first keeps its state: a start-lane step that read
     * the row before the stop must not overwrite it.
     */
    endSession(
      sessionId: string,
      state: SessionState,
      final: FinalActivity,
      error: string,
      now: number,
    ): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET state = ?, error = ?, ack_due_at = NULL, start_due_at = NULL,
            final_key = COALESCE(final_key, ?), final_body = COALESCE(final_body, ?),
            final_due_at = COALESCE(final_due_at, ?), mirror_due_at = ?, updated_at = ?
          WHERE session_id = ? AND state != 'stopped'`,
        )
        .run(state, error, final.key, final.body, now, now, now, sessionId);
    },

    /** Linear has the final activity `key`: the slot is free. */
    clearFinal(sessionId: string, key: string, now: number): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET final_key = NULL, final_body = NULL, final_due_at = NULL,
            updated_at = ? WHERE session_id = ? AND final_key = ?`,
        )
        .run(now, sessionId, key);
    },

    /**
     * Sets the mirror's next deadline from the row as it is now, in one
     * statement, so a bump that landed while the step ran is never lost: a
     * pending final's own retry time first (new events never cut it short),
     * then unread events or an owed reply (now), else `wantAt` (a throttled
     * step or a heartbeat, or null).
     */
    finishMirror(sessionId: string, wantAt: number | null, now: number): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET mirror_due_at = CASE
              WHEN final_key IS NOT NULL THEN final_due_at
              WHEN (state = 'running' AND pump_gen > pump_done_gen) OR ${OWES_REPLY_SQL} THEN ?
              ELSE ? END
          WHERE session_id = ?`,
        )
        .run(now, wantAt, sessionId);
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
    replayRecord(requestId: string): ReplayRecord | null {
      const row = db()
        .prepare(
          `SELECT outcome, attempts, next_at AS nextAt, checked_at AS checkedAt
          FROM hookdeck_replays WHERE request_id = ?`,
        )
        .get(requestId) as ReplayRecord | undefined;
      return row ?? null;
    },

    /** Records what a sweep did with a request, and when to look at it again (or null). */
    recordReplay(
      requestId: string,
      outcome: ReplayOutcome,
      attempts: number,
      nextAt: number | null,
      now: number,
    ): void {
      db()
        .prepare(
          `INSERT INTO hookdeck_replays (request_id, outcome, attempts, next_at, checked_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (request_id) DO UPDATE SET outcome = excluded.outcome,
            attempts = excluded.attempts, next_at = excluded.next_at,
            checked_at = excluded.checked_at`,
        )
        .run(requestId, outcome, attempts, nextAt, now);
    },

    /**
     * Requests to look at again now: unsettled ones whose time came, and
     * unconfirmed or given-up ones last tried before the tunnel's current
     * connection began.
     */
    dueReplays(now: number, connectedAt: number, limit: number): string[] {
      return (
        db()
          .prepare(
            `SELECT request_id AS id FROM hookdeck_replays
            WHERE (outcome IN ('pending', 'unconfirmed') AND next_at <= ?)
              OR (outcome IN ('unconfirmed', 'gave-up') AND checked_at < ?)
            ORDER BY checked_at LIMIT ?`,
          )
          .all(now, connectedAt, limit) as Array<{ id: string }>
      ).map((row) => row.id);
    },

    /** When the earliest unsettled request is due, or null. */
    nextReplayAt(): number | null {
      return (
        db()
          .prepare(
            `SELECT MIN(next_at) AS at FROM hookdeck_replays
            WHERE outcome IN ('pending', 'unconfirmed')`,
          )
          .get() as { at: number | null }
      ).at;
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
    ...claimRows(db),
    ...mirrorQueries(db),
    ...metaQueries(db),
  };
}
