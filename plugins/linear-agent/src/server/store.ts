/**
 * The plugin's SQLite state: pending OAuth installs, one installation per
 * Linear workspace with its tokens, and the durable webhook event log. Every
 * statement is synchronous on bb's better-sqlite3 handle, so each write is
 * durable when the call returns.
 */
import { chmodSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { conversationQueries, replyQueries } from "./conversation-store.ts";
import { sessionQueries } from "./session-store.ts";
import { MAX_AGE_MS, MAX_FUTURE_MS } from "./webhook.ts";

export type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * Append-only: never edit or reorder a statement any build has run (bb records
 * each one's hash and refuses a changed one); add new ones at the end.
 */
export const MIGRATIONS = [
  `CREATE TABLE oauth_states (
    state TEXT PRIMARY KEY,
    redirect_uri TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE installations (
    organization_id TEXT PRIMARY KEY,
    organization_name TEXT NOT NULL,
    organization_url_key TEXT NOT NULL,
    app_user_id TEXT NOT NULL,
    app_user_name TEXT NOT NULL,
    access_token TEXT NOT NULL,
    refresh_token TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    scope TEXT NOT NULL,
    installed_at INTEGER NOT NULL,
    refreshed_at INTEGER,
    refresh_state TEXT NOT NULL DEFAULT 'ok',
    refresh_error TEXT,
    refresh_failures INTEGER NOT NULL DEFAULT 0,
    next_refresh_at INTEGER
  )`,
  `CREATE TABLE webhook_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    delivery_id TEXT NOT NULL UNIQUE,
    body_sha256 TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    action TEXT,
    organization_id TEXT,
    agent_session_id TEXT,
    webhook_timestamp INTEGER NOT NULL,
    received_at INTEGER NOT NULL,
    payload TEXT NOT NULL,
    hookdeck_event_id TEXT,
    hookdeck_attempt INTEGER,
    processed_at INTEGER
  )`,
  `CREATE INDEX webhook_events_received_at ON webhook_events (received_at)`,
  // Phase 2. Ingest turns each logged event into a session row and records
  // what it did in `process_outcome`; the session lanes take it from there.
  `ALTER TABLE webhook_events ADD COLUMN process_outcome TEXT`,
  `CREATE INDEX webhook_events_pending ON webhook_events (seq) WHERE processed_at IS NULL`,
  // One row per Linear agent session (session-store.ts documents the columns).
  // Each lane's `*_due_at` is when it next has work for the row; NULL is none.
  `CREATE TABLE agent_sessions (
    session_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    webhook_timestamp INTEGER NOT NULL,
    session_url TEXT,
    issue_id TEXT,
    issue_identifier TEXT,
    issue_title TEXT,
    team_key TEXT,
    branch_name TEXT,
    issue_read INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL,
    ack_at INTEGER,
    ack_lag_ms INTEGER,
    ack_attempts INTEGER NOT NULL DEFAULT 0,
    ack_due_at INTEGER,
    start_attempts INTEGER NOT NULL DEFAULT 0,
    start_due_at INTEGER,
    project_id TEXT,
    thread_id TEXT UNIQUE,
    environment_id TEXT,
    thread_url TEXT,
    links_set INTEGER NOT NULL DEFAULT 0,
    issue_checked INTEGER NOT NULL DEFAULT 0,
    pr_url TEXT,
    pr_checked_at INTEGER,
    cursor_seq INTEGER NOT NULL DEFAULT 0,
    pump_gen INTEGER NOT NULL DEFAULT 1,
    pump_done_gen INTEGER NOT NULL DEFAULT 0,
    turn_id TEXT,
    turn_state TEXT NOT NULL DEFAULT 'none',
    turn_message TEXT,
    failed_text TEXT,
    thread_gone INTEGER NOT NULL DEFAULT 0,
    final_key TEXT,
    final_body TEXT,
    final_due_at INTEGER,
    mirror_due_at INTEGER,
    last_activity_at INTEGER,
    last_activity_type TEXT,
    activity_count INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX agent_sessions_state ON agent_sessions (state, created_at)`,
  `CREATE INDEX agent_sessions_ack_due ON agent_sessions (ack_due_at) WHERE ack_due_at IS NOT NULL`,
  `CREATE INDEX agent_sessions_start_due ON agent_sessions (start_due_at) WHERE start_due_at IS NOT NULL`,
  `CREATE INDEX agent_sessions_mirror_due ON agent_sessions (mirror_due_at) WHERE mirror_due_at IS NOT NULL`,
  // Hookdeck requests the replay looked at (hookdeck-replay.ts explains the
  // outcomes). `next_at` is when an unsettled one is looked at again.
  `CREATE TABLE hookdeck_replays (
    request_id TEXT PRIMARY KEY,
    outcome TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at INTEGER,
    checked_at INTEGER NOT NULL
  )`,
  `CREATE TABLE plugin_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // `pr_url` is the pull request found for the session, recorded before it is
  // linked; `pr_linked` says Linear has the link. Rows linked before are done.
  `ALTER TABLE agent_sessions ADD COLUMN pr_linked INTEGER NOT NULL DEFAULT 0`,
  `UPDATE agent_sessions SET pr_linked = 1 WHERE pr_url IS NOT NULL`,
  // The conversation (conversation-store.ts). `inbox_due_at`
  // is the inbox lane's deadline. `turn_start_seq` is where the root turn
  // started; a stop silences every turn that started at or before
  // `quiet_through_seq`.
  `ALTER TABLE agent_sessions ADD COLUMN inbox_due_at INTEGER`,
  `ALTER TABLE agent_sessions ADD COLUMN turn_start_seq INTEGER`,
  `ALTER TABLE agent_sessions ADD COLUMN quiet_through_seq INTEGER`,
  `CREATE INDEX agent_sessions_inbox_due ON agent_sessions (inbox_due_at) WHERE inbox_due_at IS NOT NULL`,
  // One row per Linear `prompt` activity (a follow-up, an answer, or a stop),
  // keyed by Linear's activity id, so a replayed event finds it already here.
  // `reply_*` is a final activity the session owes because of it, moved into
  // the session's final slot in turn.
  `CREATE TABLE session_prompts (
    activity_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    body TEXT,
    author TEXT,
    linear_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    outcome TEXT,
    interaction_id TEXT,
    send_from_seq INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    due_at INTEGER,
    ack_at INTEGER,
    ack_due_at INTEGER,
    ack_attempts INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    reply_key TEXT,
    reply_body TEXT,
    reply_state TEXT,
    reply_owed_at INTEGER,
    replied_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX session_prompts_session ON session_prompts (session_id, event_seq)`,
  // One row per bb pending interaction of a session's thread: relayed to
  // Linear as an elicitation, or answered by a notice that it waits in bb.
  `CREATE TABLE session_interactions (
    interaction_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    turn_id TEXT,
    relay INTEGER NOT NULL,
    reason TEXT NOT NULL,
    spec TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    reply_key TEXT,
    reply_body TEXT,
    reply_state TEXT,
    reply_owed_at INTEGER,
    replied_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX session_interactions_session ON session_interactions (session_id, status)`,
  // Phase 3 as simplified (BBP-304 round 1), on top of the statements above:
  // `prompt_ack_due_at` and `stop_due_at` are the acknowledgement and stop
  // lanes' deadlines, `stop_at` the Linear time of a stop the mirror is
  // silent for. Columns above that nothing reads any more stay.
  `ALTER TABLE agent_sessions ADD COLUMN prompt_ack_due_at INTEGER`,
  `ALTER TABLE agent_sessions ADD COLUMN stop_at INTEGER`,
  `ALTER TABLE agent_sessions ADD COLUMN stop_due_at INTEGER`,
  `CREATE INDEX agent_sessions_prompt_ack_due ON agent_sessions (prompt_ack_due_at)
    WHERE prompt_ack_due_at IS NOT NULL`,
  `CREATE INDEX agent_sessions_stop_due ON agent_sessions (stop_due_at)
    WHERE stop_due_at IS NOT NULL`,
  `ALTER TABLE session_prompts ADD COLUMN dropped INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE session_prompts ADD COLUMN sent_at INTEGER`,
  // Answers from Linear are gone: one still in flight is dropped.
  `UPDATE session_prompts SET status = 'done', outcome = 'dropped', due_at = NULL
    WHERE status = 'answering'`,
  `CREATE INDEX session_prompts_open ON session_prompts (session_id, kind, linear_at, event_seq)
    WHERE status != 'done'`,
  `CREATE INDEX session_prompts_ack ON session_prompts (session_id, ack_due_at)
    WHERE ack_due_at IS NOT NULL`,
  // Stops and follow-ups by Linear's time, settled ones included: a stop is
  // compared with every follow-up of its session, and the reverse.
  `CREATE INDEX session_prompts_kind ON session_prompts (session_id, kind, linear_at)`,
  // Final activities the conversation owes Linear (a stop's response, a
  // question's elicitation), keyed by the final's key, moved into the
  // session's one final slot in turn: `owed`, then `slotted`, then `posted`.
  `CREATE TABLE session_replies (
    key TEXT PRIMARY KEY,
    session_id TEXT NOT NULL,
    body TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'owed',
    owed_at INTEGER NOT NULL
  )`,
  `CREATE INDEX session_replies_owed ON session_replies (session_id, owed_at) WHERE state = 'owed'`,
  // Replies the first schema kept on its prompt and interaction rows move here.
  `INSERT OR IGNORE INTO session_replies (key, session_id, body, state, owed_at)
    SELECT reply_key, session_id, reply_body,
      CASE reply_state WHEN 'owed' THEN 'owed' WHEN 'slotted' THEN 'slotted' ELSE 'posted' END,
      COALESCE(reply_owed_at, created_at)
    FROM session_prompts WHERE reply_key IS NOT NULL AND reply_body IS NOT NULL`,
  `INSERT OR IGNORE INTO session_replies (key, session_id, body, state, owed_at)
    SELECT reply_key, session_id, reply_body,
      CASE reply_state WHEN 'owed' THEN 'owed' WHEN 'slotted' THEN 'slotted' ELSE 'posted' END,
      COALESCE(reply_owed_at, created_at)
    FROM session_interactions WHERE reply_key IS NOT NULL AND reply_body IS NOT NULL`,
  // Phase 4: routing. `issue_labels` is the issue's label names as JSON;
  // `route_rule` and `route_detail` say which rule chose `project_id` and why.
  // `route_state`, `route_options`, `route_select_at` and `route_reply` served
  // a project question that was removed before release; nothing reads them.
  `ALTER TABLE agent_sessions ADD COLUMN issue_labels TEXT`,
  `ALTER TABLE agent_sessions ADD COLUMN route_rule TEXT`,
  `ALTER TABLE agent_sessions ADD COLUMN route_detail TEXT`,
  `ALTER TABLE agent_sessions ADD COLUMN route_state TEXT`,
  `ALTER TABLE agent_sessions ADD COLUMN route_options TEXT`,
  `ALTER TABLE agent_sessions ADD COLUMN route_select_at INTEGER`,
  `ALTER TABLE agent_sessions ADD COLUMN route_reply TEXT`,
  // Phase 5: who started the session. `linear`: a delegation or mention
  // (its `created` event). `bb`: `bb linear session start` linked an
  // existing thread (outbound.ts), with no `created` event (event_seq 0).
  `ALTER TABLE agent_sessions ADD COLUMN origin TEXT NOT NULL DEFAULT 'linear'`,
  // A session bb is creating on an issue, recorded before Linear's answer.
  // While it exists, ingest holds the issue's `created` webhooks
  // (outbound.ts); it is dropped once the create ends.
  `CREATE TABLE session_claims (
    thread_id TEXT PRIMARY KEY,
    organization_id TEXT NOT NULL,
    issue_id TEXT NOT NULL,
    issue_identifier TEXT NOT NULL,
    issue_title TEXT,
    team_key TEXT,
    project_id TEXT NOT NULL,
    environment_id TEXT,
    thread_url TEXT,
    cursor_seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  // BBP-369: the session answered (a final posted, or a stop owes its
  // response), so no opening thought (acknowledgement, routing note) may go,
  // even when a follow-up restarts the work.
  `ALTER TABLE agent_sessions ADD COLUMN opening_ended_at INTEGER`,
  // Sessions past their opening before the column existed, by the same facts
  // that set it now: a stop before the start (`stopped`), or a final posted
  // (a posted reply, or a response or error as the last activity).
  `UPDATE agent_sessions SET opening_ended_at = COALESCE(last_activity_at, updated_at)
    WHERE opening_ended_at IS NULL AND (state = 'stopped'
      OR last_activity_type IN ('response', 'error')
      OR session_id IN (SELECT session_id FROM session_replies WHERE state = 'posted'))`,
  `CREATE TABLE self_delegations (
    attempt TEXT PRIMARY KEY, organization_id TEXT NOT NULL, issue_id TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  )`,
  `CREATE INDEX ignored_sessions ON webhook_events(organization_id,agent_session_id) WHERE process_outcome='ignored-self'`,
  `ALTER TABLE agent_sessions ADD COLUMN note_seq INTEGER`,
  `CREATE TABLE session_notes (
 session_id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL,
 PRIMARY KEY(session_id,seq)
 ) WITHOUT ROWID`,
  // Earlier builds saved only a sequence. Those notes were already visible.
  `INSERT INTO session_notes SELECT session_id,note_seq,'Done.' FROM agent_sessions WHERE note_seq IS NOT NULL`,
  `ALTER TABLE agent_sessions ADD COLUMN turn_message_seq INTEGER`,
  // BBP-268: the span of time in which a session on the issue is bb's own
  // (`beginDelegation`), one row per write. It replaces `self_delegations`,
  // which told only how soon the webhook had to arrive. That table stays,
  // unread, so an earlier build still runs on this database.
  `CREATE TABLE delegation_windows (
    attempt TEXT PRIMARY KEY, organization_id TEXT NOT NULL, issue_id TEXT NOT NULL,
    since_at INTEGER NOT NULL, until_at INTEGER NOT NULL
  )`,
  `CREATE INDEX delegation_windows_issue ON delegation_windows (organization_id, issue_id)`,
  `CREATE INDEX delegation_windows_until ON delegation_windows (until_at)`,
  // `expires_at` was 60 s after the write.
  `INSERT INTO delegation_windows SELECT attempt, organization_id, issue_id,
    expires_at - 120000, expires_at FROM self_delegations`,
];

/** How far from bb's write a session may be timed and still be bb's own: Linear creates it a moment later. */
export const DELEGATION_SLACK_MS = 60_000;
/**
 * How long a delegation bb made is remembered: longer than the listener
 * accepts a delivery (MAX_AGE_MS, by its send time), plus a day, since a
 * delivery Linear sends again (for about 7 hours) is timed later than its session.
 */
export const DELEGATION_RETENTION_MS = MAX_AGE_MS + 24 * 60 * 60_000;

/** How long an authorize URL stays usable. */
export const OAUTH_STATE_TTL_MS = 15 * 60_000;

/**
 * `ok`: tokens are current. `retrying`: the last refresh failed in a way a
 * later attempt can fix, at `nextRefreshAt`. `reinstall`: Linear rejected the
 * refresh token, so only a new install recovers.
 */
export type RefreshState = "ok" | "retrying" | "reinstall";

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms. */
  expiresAt: number;
  scope: string;
}

export interface Installation extends Tokens {
  organizationId: string;
  organizationName: string;
  organizationUrlKey: string;
  appUserId: string;
  appUserName: string;
  installedAt: number;
  refreshedAt: number | null;
  refreshState: RefreshState;
  refreshError: string | null;
  refreshFailures: number;
  nextRefreshAt: number | null;
}

/** An event as `status` shows it; the payload stays in the log. */
export interface EventSummary {
  seq: number;
  type: string;
  action: string | null;
  organizationId: string | null;
  agentSessionId: string | null;
  receivedAt: number;
  /** Linear's signed send time, so `receivedAt - webhookTimestamp` is the delivery latency. */
  webhookTimestamp: number;
  hookdeckEventId: string | null;
  hookdeckAttempt: number | null;
}

export interface NewEvent {
  deliveryId: string;
  bodySha256: string;
  type: string;
  action: string | null;
  organizationId: string | null;
  agentSessionId: string | null;
  webhookTimestamp: number;
  receivedAt: number;
  payload: string;
  /** Unsigned Hookdeck headers, kept for tracing only. */
  hookdeckEventId: string | null;
  hookdeckAttempt: number | null;
}

interface InstallationRow {
  organization_id: string;
  organization_name: string;
  organization_url_key: string;
  app_user_id: string;
  app_user_name: string;
  access_token: string;
  refresh_token: string;
  expires_at: number;
  scope: string;
  installed_at: number;
  refreshed_at: number | null;
  refresh_state: RefreshState;
  refresh_error: string | null;
  refresh_failures: number;
  next_refresh_at: number | null;
}

const toInstallation = (row: InstallationRow): Installation => ({
  organizationId: row.organization_id,
  organizationName: row.organization_name,
  organizationUrlKey: row.organization_url_key,
  appUserId: row.app_user_id,
  appUserName: row.app_user_name,
  accessToken: row.access_token,
  refreshToken: row.refresh_token,
  expiresAt: row.expires_at,
  scope: row.scope,
  installedAt: row.installed_at,
  refreshedAt: row.refreshed_at,
  refreshState: row.refresh_state,
  refreshError: row.refresh_error,
  refreshFailures: row.refresh_failures,
  nextRefreshAt: row.next_refresh_at,
});

export type Store = ReturnType<typeof openStore>;

/**
 * Migrates the plugin database and returns its operations. `database` is
 * called per operation because bb closes the handle on reload.
 */
/**
 * Limits the plugin's storage to its owner: the directory 0700, and the
 * database and its WAL and shared-memory files 0600. bb creates them under the
 * process umask, often world-readable, and they hold OAuth tokens. The
 * directory comes first, so nobody else can open the database meanwhile; files
 * SQLite creates later take the database's mode.
 */
function restrictToOwner(storage: BbPluginApi["storage"]): void {
  chmodSync(dirname(storage.experimental_directory()), 0o700);
  const file = storage.database().name;
  chmodSync(dirname(file), 0o700);
  for (const path of [file, `${file}-wal`, `${file}-shm`]) {
    if (existsSync(path)) chmodSync(path, 0o600);
  }
}

export function openStore(storage: BbPluginApi["storage"], clock = Date.now) {
  restrictToOwner(storage);
  storage.migrate(storage.database(), MIGRATIONS);
  restrictToOwner(storage);
  const db = (): Database => storage.database();

  return {
    ...sessionQueries(db),
    ...conversationQueries(db),
    ...replyQueries(db),

    /**
     * Records that bb is about to delegate the issue to itself, so the write's
     * webhook cannot win the race. The caller then says how the write ended.
     * Attempts are independent: a refused retry never forgets an earlier write.
     *
     * Sessions carry the time of Linear's clock, which may be MAX_FUTURE_MS off
     * bb's. The window allows for that until Linear confirms the write; then it
     * need only reach `linearAt`, the write's time by that clock. One further
     * off is left out: an update that changed nothing answers with the time of
     * an older one.
     */
    beginDelegation(org: string, issue: string) {
      const attempt = crypto.randomUUID();
      const startedAt = clock();
      const remember = (now: number, linearAt?: number) => {
        const times = [startedAt, now];
        if (
          linearAt !== undefined &&
          linearAt >= startedAt - MAX_FUTURE_MS &&
          linearAt <= now + MAX_FUTURE_MS
        ) {
          times.push(linearAt);
        }
        const slack = DELEGATION_SLACK_MS + (linearAt === undefined ? MAX_FUTURE_MS : 0);
        db()
          .prepare(
            `INSERT OR REPLACE INTO delegation_windows
              (attempt, organization_id, issue_id, since_at, until_at) VALUES (?, ?, ?, ?, ?)`,
          )
          .run(attempt, org, issue, Math.min(...times) - slack, Math.max(...times) + slack);
      };
      // Old windows go here: those no delivery can need any more, counting from
      // now or from when the oldest session event still waiting for ingest came.
      // The index is named so that only waiting events are read, never the
      // whole log.
      db()
        .prepare(
          `DELETE FROM delegation_windows WHERE until_at <= (
            SELECT coalesce(min(received_at), ?) FROM webhook_events
              INDEXED BY webhook_events_pending
              WHERE processed_at IS NULL AND type = 'AgentSessionEvent' AND action = 'created'
          ) - ?`,
        )
        .run(startedAt, DELEGATION_RETENTION_MS);
      remember(startedAt);
      return {
        confirmed: (linearAt: number) =>
          remember(clock(), Number.isFinite(linearAt) ? linearAt : undefined),
        /** The write may have reached Linear, or not. */
        unanswered: () => remember(clock()),
        refused: () => {
          db().prepare("DELETE FROM delegation_windows WHERE attempt = ?").run(attempt);
        },
      };
    },
    /** Whether bb was delegating the issue to itself at `at` (epoch ms). */
    selfDelegated(org: string, issue: string, at: number) {
      return !!db()
        .prepare(
          `SELECT 1 FROM delegation_windows WHERE organization_id=? AND issue_id=?
            AND since_at<=? AND until_at>? LIMIT 1`,
        )
        .get(org, issue, at, at);
    },
    maxWebhookSeq() {
      const row = db().prepare("SELECT coalesce(max(seq),0) AS seq FROM webhook_events").get() as {
        seq: number;
      };
      return row.seq;
    },
    delegationEvidence(org: string, issue: string, sinceSeq: number) {
      const events = db()
        .prepare(`SELECT action, agent_session_id AS sessionId, process_outcome AS outcome, processed_at AS processedAt,
        json_extract(payload,'$.agentSession.creatorId') AS creatorId,
        json_extract(payload,'$.actor.id') AS actorId, json_extract(payload,'$.actor.type') AS actorType
        FROM webhook_events WHERE seq>? AND organization_id=? AND type='AgentSessionEvent'
        AND (json_extract(payload,'$.agentSession.issueId')=? OR json_extract(payload,'$.agentSession.issue.id')=?
        OR agent_session_id IN (SELECT agent_session_id FROM webhook_events WHERE seq>? AND organization_id=? AND type='AgentSessionEvent'
        AND coalesce(json_extract(payload,'$.agentSession.issue.id'),json_extract(payload,'$.agentSession.issueId'))=?))
        ORDER BY seq`)
        .all(sinceSeq, org, issue, issue, sinceSeq, org, issue);
      const { sessions } = db()
        .prepare(
          "SELECT count(*) AS sessions FROM agent_sessions WHERE organization_id=? AND issue_id=?",
        )
        .get(org, issue) as { sessions: number };
      return { count: events.length, events, sessions };
    },

    /** Records a fresh install attempt and drops expired ones. */
    putOAuthState(state: string, redirectUri: string, now: number): void {
      const conn = db();
      conn.transaction(() => {
        conn.prepare(`DELETE FROM oauth_states WHERE created_at < ?`).run(now - OAUTH_STATE_TTL_MS);
        conn
          .prepare(`INSERT INTO oauth_states (state, redirect_uri, created_at) VALUES (?, ?, ?)`)
          .run(state, redirectUri, now);
      })();
    },

    /**
     * Deletes `state` and returns its redirect URI when it was issued within
     * the TTL. A state works once: a second call returns null.
     */
    takeOAuthState(state: string, now: number): { redirectUri: string } | null {
      const row = db()
        .prepare(`DELETE FROM oauth_states WHERE state = ? RETURNING redirect_uri, created_at`)
        .get(state) as { redirect_uri: string; created_at: number } | undefined;
      if (row === undefined || row.created_at < now - OAUTH_STATE_TTL_MS) return null;
      return { redirectUri: row.redirect_uri };
    },

    /** Inserts or replaces a workspace's installation, clearing any refresh failure. */
    putInstallation(
      install: Pick<
        Installation,
        | "organizationId"
        | "organizationName"
        | "organizationUrlKey"
        | "appUserId"
        | "appUserName"
        | keyof Tokens
      >,
      now: number,
    ): void {
      db()
        .prepare(
          `INSERT INTO installations (
            organization_id, organization_name, organization_url_key, app_user_id, app_user_name,
            access_token, refresh_token, expires_at, scope, installed_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (organization_id) DO UPDATE SET
            organization_name = excluded.organization_name,
            organization_url_key = excluded.organization_url_key,
            app_user_id = excluded.app_user_id,
            app_user_name = excluded.app_user_name,
            access_token = excluded.access_token,
            refresh_token = excluded.refresh_token,
            expires_at = excluded.expires_at,
            scope = excluded.scope,
            installed_at = excluded.installed_at,
            refreshed_at = NULL,
            refresh_state = 'ok',
            refresh_error = NULL,
            refresh_failures = 0,
            next_refresh_at = NULL`,
        )
        .run(
          install.organizationId,
          install.organizationName,
          install.organizationUrlKey,
          install.appUserId,
          install.appUserName,
          install.accessToken,
          install.refreshToken,
          install.expiresAt,
          install.scope,
          now,
        );
    },

    installation(organizationId: string): Installation | null {
      const row = db()
        .prepare(`SELECT * FROM installations WHERE organization_id = ?`)
        .get(organizationId) as InstallationRow | undefined;
      return row === undefined ? null : toInstallation(row);
    },

    installations(): Installation[] {
      const rows = db()
        .prepare(`SELECT * FROM installations ORDER BY installed_at`)
        .all() as InstallationRow[];
      return rows.map(toInstallation);
    },

    /**
     * Replaces the tokens only if the row still holds `previousRefreshToken`,
     * in one statement, so a rotated refresh token is never lost or
     * overwritten by an older one. Returns whether it replaced them.
     */
    rotateTokens(
      organizationId: string,
      previousRefreshToken: string,
      tokens: Tokens,
      now: number,
    ): boolean {
      const result = db()
        .prepare(
          `UPDATE installations SET
            access_token = ?, refresh_token = ?, expires_at = ?, scope = ?,
            refreshed_at = ?, refresh_state = 'ok', refresh_error = NULL,
            refresh_failures = 0, next_refresh_at = NULL
          WHERE organization_id = ? AND refresh_token = ?`,
        )
        .run(
          tokens.accessToken,
          tokens.refreshToken,
          tokens.expiresAt,
          tokens.scope,
          now,
          organizationId,
          previousRefreshToken,
        );
      return result.changes === 1;
    },

    /**
     * Records a failed refresh of `previousRefreshToken`; the tokens stay as
     * they were. Like `rotateTokens`, it applies only while the row still holds
     * that token, so a refresh that a reinstall superseded cannot mark the new
     * tokens failed. Returns whether it recorded the failure.
     */
    recordRefreshFailure(
      organizationId: string,
      previousRefreshToken: string,
      failure: { state: Exclude<RefreshState, "ok">; error: string; nextRefreshAt: number | null },
    ): boolean {
      const result = db()
        .prepare(
          `UPDATE installations SET
            refresh_state = ?, refresh_error = ?, next_refresh_at = ?,
            refresh_failures = refresh_failures + 1
          WHERE organization_id = ? AND refresh_token = ?`,
        )
        .run(
          failure.state,
          failure.error,
          failure.nextRefreshAt,
          organizationId,
          previousRefreshToken,
        );
      return result.changes === 1;
    },

    /** Lets every retrying refresh run at once, e.g. after the OAuth client is set again. */
    clearRefreshBackoff(): void {
      db()
        .prepare(`UPDATE installations SET next_refresh_at = NULL WHERE refresh_state = 'retrying'`)
        .run();
    },

    /**
     * Appends a delivery unless the log already has its delivery id or its
     * exact body. Returns false for a duplicate.
     */
    appendEvent(event: NewEvent): boolean {
      const result = db()
        .prepare(
          `INSERT INTO webhook_events (
            delivery_id, body_sha256, type, action, organization_id, agent_session_id,
            webhook_timestamp, received_at, payload, hookdeck_event_id, hookdeck_attempt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT DO NOTHING`,
        )
        .run(
          event.deliveryId,
          event.bodySha256,
          event.type,
          event.action,
          event.organizationId,
          event.agentSessionId,
          event.webhookTimestamp,
          event.receivedAt,
          event.payload,
          event.hookdeckEventId,
          event.hookdeckAttempt,
        );
      return result.changes === 1;
    },

    /** Whether the log already has this delivery id or these exact body bytes. */
    hasEvent(deliveryId: string, bodySha256: string): boolean {
      return (
        db()
          .prepare(`SELECT 1 FROM webhook_events WHERE delivery_id = ? OR body_sha256 = ? LIMIT 1`)
          .get(deliveryId, bodySha256) !== undefined
      );
    },

    ignoredSelf(org: string, id: string) {
      return !!db()
        .prepare(
          "SELECT 1 FROM webhook_events WHERE organization_id=? AND agent_session_id=? AND process_outcome='ignored-self' LIMIT 1",
        )
        .get(org, id);
    },
    discardEarlyPrompts(org: string, id: string) {
      db()
        .prepare(
          "DELETE FROM session_prompts WHERE session_id=? AND EXISTS (SELECT 1 FROM webhook_events WHERE seq=session_prompts.event_seq AND organization_id=?) AND status='pending'",
        )
        .run(id, org);
    },
    /** The newest `limit` events, newest first. */
    recentEvents(limit: number): EventSummary[] {
      return db()
        .prepare(
          `SELECT seq, type, action, organization_id AS organizationId,
            agent_session_id AS agentSessionId, received_at AS receivedAt,
            webhook_timestamp AS webhookTimestamp, hookdeck_event_id AS hookdeckEventId,
            hookdeck_attempt AS hookdeckAttempt
          FROM webhook_events ORDER BY seq DESC LIMIT ?`,
        )
        .all(limit) as EventSummary[];
    },

    eventCount(): number {
      return (db().prepare(`SELECT COUNT(*) AS n FROM webhook_events`).get() as { n: number }).n;
    },
  };
}
