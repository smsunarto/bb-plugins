/**
 * The conversation half of the session state (migrations in store.ts):
 *
 * - `session_prompts`: one row per Linear `prompt` activity, keyed by its id,
 *   so a replayed `prompted` event finds its row and never acts twice. A row
 *   is a follow-up to pass on or a stop. `sending` is written before the bb
 *   call, with the thread's last seq then, so a retry looks there first.
 *   Linear's own time (`linear_at`) orders them: a follow-up written before
 *   the newest stop is never sent, whenever it arrives.
 * - `session_replies`: final activities the conversation owes Linear (a
 *   stop's response, a question's elicitation), keyed by the final's key.
 *   Each waits until the session's one final slot is free and moves into it
 *   in one transaction (`slotReply`); the mirror posts it exactly once, as
 *   any other final.
 */
import { exactOption, type SelectOption } from "./routing.ts";
import type { FinalActivity, SessionState } from "./session-store.ts";
import type { Database } from "./store.ts";

/** `pending`: to act on. `sending`: the bb call may have run. `done`: `outcome` says how it ended. */
export type PromptStatus = "pending" | "sending" | "done";

export interface PromptRow {
  activityId: string;
  sessionId: string;
  kind: "message" | "stop";
  body: string | null;
  author: string | null;
  /** When Linear created the prompt, by Linear's clock. */
  linearAt: number;
  status: PromptStatus;
  outcome: string | null;
  /** The thread's last seq before the bb call; a retry looks after it for what the call did. */
  sendFromSeq: number | null;
  attempts: number;
  dueAt: number | null;
  /** A stop: how many follow-ups written before it were dropped. */
  dropped: number;
  /** A follow-up: when bb took it, by bb's clock. */
  sentAt: number | null;
  /** The acknowledging `thought` is owed and due then. */
  ackDueAt: number | null;
  ackAttempts: number;
}

export interface NewPrompt {
  activityId: string;
  sessionId: string;
  eventSeq: number;
  kind: "message" | "stop";
  body: string | null;
  author: string | null;
  linearAt: number;
}

export type PromptPatch = Partial<
  Pick<
    PromptRow,
    "status" | "outcome" | "attempts" | "dueAt" | "dropped" | "sentAt" | "ackDueAt" | "ackAttempts"
  >
>;

const PROMPT_COLUMNS = `activity_id AS activityId, session_id AS sessionId, kind, body, author,
  linear_at AS linearAt, status, outcome, send_from_seq AS sendFromSeq, attempts, due_at AS dueAt,
  dropped, sent_at AS sentAt, ack_due_at AS ackDueAt, ack_attempts AS ackAttempts`;
const PROMPT_FIELDS: Record<keyof PromptPatch, string> = {
  status: "status",
  outcome: "outcome",
  attempts: "attempts",
  dueAt: "due_at",
  dropped: "dropped",
  sentAt: "sent_at",
  ackDueAt: "ack_due_at",
  ackAttempts: "ack_attempts",
};
/** Open prompts of one kind, Linear's oldest first. */
const OPEN = `FROM session_prompts WHERE session_id = ? AND kind = ? AND status != 'done'
  ORDER BY linear_at, event_seq LIMIT 1`;

function patchPrompt(db: () => Database, activityId: string, patch: PromptPatch, now: number) {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
  db()
    .prepare(
      `UPDATE session_prompts SET ${[
        ...entries.map(([key]) => `${PROMPT_FIELDS[key as keyof PromptPatch]} = ?`),
        "updated_at = ?",
      ].join(", ")} WHERE activity_id = ?`,
    )
    .run(...entries.map(([, value]) => value as string | number | null), now, activityId);
}

/** Owes `reply` once (by its key); the mirror posts it when the final slot is free. */
function oweReply(
  db: () => Database,
  sessionId: string,
  reply: FinalActivity,
  now: number,
): boolean {
  const inserted =
    db()
      .prepare(
        `INSERT INTO session_replies (key, session_id, body, owed_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (key) DO NOTHING`,
      )
      .run(reply.key, sessionId, reply.body, now).changes === 1;
  if (inserted) {
    db()
      .prepare(
        `UPDATE agent_sessions SET mirror_due_at = MIN(COALESCE(mirror_due_at, ?), ?)
          WHERE session_id = ?`,
      )
      .run(now, now, sessionId);
  }
  return inserted;
}

/** Drops the session's open follow-ups Linear wrote before `before`; returns how many. */
function dropBefore(db: () => Database, sessionId: string, before: number, now: number) {
  return db()
    .prepare(
      `UPDATE session_prompts SET status = 'done', outcome = 'dropped', due_at = NULL,
          ack_due_at = NULL, updated_at = ?
        WHERE session_id = ? AND kind = 'message' AND status = 'pending' AND linear_at < ?`,
    )
    .run(now, sessionId, before).changes;
}

/** Wakes a lane of the session now. */
function wake(
  db: () => Database,
  column: "inbox_due_at" | "stop_due_at" | "prompt_ack_due_at",
  sessionId: string,
  now: number,
) {
  db()
    .prepare(
      `UPDATE agent_sessions SET ${column} = MIN(COALESCE(${column}, ?), ?) WHERE session_id = ?`,
    )
    .run(now, now, sessionId);
}

/** The session's prompts that waited (for its thread, or its row) are due now, in every lane. */
function wakeAll(db: () => Database, sessionId: string, now: number) {
  db()
    .prepare(
      `UPDATE session_prompts SET due_at = ?
        WHERE session_id = ? AND status != 'done' AND due_at IS NULL`,
    )
    .run(now, sessionId);
  wake(db, "inbox_due_at", sessionId, now);
  wake(db, "stop_due_at", sessionId, now);
  wake(db, "prompt_ack_due_at", sessionId, now);
}

/**
 * A stop: the mirror goes silent and the follow-ups written before it are
 * dropped. A stop older than a follow-up bb already took is answered
 * without stopping anything: it would stop newer work.
 */
function stopArrived(db: () => Database, stop: NewPrompt, now: number, stale: () => FinalActivity) {
  const newer = db()
    .prepare(
      `SELECT 1 FROM session_prompts WHERE session_id = ? AND kind = 'message'
          AND sent_at IS NOT NULL AND linear_at > ? LIMIT 1`,
    )
    .get(stop.sessionId, stop.linearAt);
  if (newer !== undefined) {
    patchPrompt(db, stop.activityId, { status: "done", outcome: "stale", dueAt: null }, now);
    oweReply(db, stop.sessionId, stale(), now);
    return;
  }
  const dropped = dropBefore(db, stop.sessionId, stop.linearAt, now);
  db()
    .prepare(`UPDATE session_prompts SET dropped = ? WHERE activity_id = ?`)
    .run(dropped, stop.activityId);
  db()
    .prepare(
      `UPDATE agent_sessions SET stop_at = MAX(COALESCE(stop_at, 0), ?), updated_at = ?
        WHERE session_id = ?`,
    )
    .run(stop.linearAt, now, stop.sessionId);
}

export function conversationQueries(db: () => Database) {
  return {
    /**
     * Records a prompt the first time Linear sends it, in one transaction:
     * false when it was already here. A follow-up written before the
     * session's newest stop is recorded as dropped.
     */
    insertPrompt(prompt: NewPrompt, now: number, staleStop: () => FinalActivity): boolean {
      const conn = db();
      return conn.transaction(() => {
        const stoppedAfter =
          prompt.kind === "message" &&
          conn
            .prepare(
              `SELECT 1 FROM session_prompts WHERE session_id = ? AND kind = 'stop'
                AND linear_at > ? LIMIT 1`,
            )
            .get(prompt.sessionId, prompt.linearAt) !== undefined;
        const live = prompt.kind === "message" && !stoppedAfter;
        const inserted =
          conn
            .prepare(
              `INSERT INTO session_prompts (activity_id, session_id, event_seq, kind, body, author,
                linear_at, status, outcome, due_at, ack_due_at, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (activity_id) DO NOTHING`,
            )
            .run(
              prompt.activityId,
              prompt.sessionId,
              prompt.eventSeq,
              prompt.kind,
              prompt.body,
              prompt.author,
              prompt.linearAt,
              stoppedAfter ? "done" : "pending",
              stoppedAfter ? "dropped" : null,
              stoppedAfter ? null : now,
              live ? now : null,
              now,
              now,
            ).changes === 1;
        if (!inserted) return false;
        if (prompt.kind === "stop") stopArrived(db, prompt, now, staleStop);
        wake(db, prompt.kind === "stop" ? "stop_due_at" : "inbox_due_at", prompt.sessionId, now);
        if (live) wake(db, "prompt_ack_due_at", prompt.sessionId, now);
        return true;
      })();
    },

    prompt(activityId: string): PromptRow | null {
      return (
        (db()
          .prepare(`SELECT ${PROMPT_COLUMNS} FROM session_prompts WHERE activity_id = ?`)
          .get(activityId) as PromptRow | undefined) ?? null
      );
    },

    /** The session's oldest open stop or follow-up. */
    nextPrompt(sessionId: string, kind: "message" | "stop"): PromptRow | null {
      return (
        (db().prepare(`SELECT ${PROMPT_COLUMNS} ${OPEN}`).get(sessionId, kind) as
          | PromptRow
          | undefined) ?? null
      );
    },

    /** Follow-ups whose acknowledgement is due. */
    dueAcks(sessionId: string, now: number): PromptRow[] {
      return db()
        .prepare(
          `SELECT ${PROMPT_COLUMNS} FROM session_prompts
          WHERE session_id = ? AND ack_due_at IS NOT NULL AND ack_due_at <= ? ORDER BY linear_at`,
        )
        .all(sessionId, now) as PromptRow[];
    },

    patchPrompt: (activityId: string, patch: PromptPatch, now: number) =>
      patchPrompt(db, activityId, patch, now),

    /** Whether a stop for the session arrived, handled or not. */
    hasStop(sessionId: string): boolean {
      return (
        db()
          .prepare(`SELECT 1 FROM session_prompts WHERE session_id = ? AND kind = 'stop' LIMIT 1`)
          .get(sessionId) !== undefined
      );
    },

    /** The session's newest stop by Linear's time, or null. */
    newestStop(sessionId: string): PromptRow | null {
      return (
        (db()
          .prepare(
            `SELECT ${PROMPT_COLUMNS} FROM session_prompts WHERE session_id = ? AND kind = 'stop'
            ORDER BY linear_at DESC LIMIT 1`,
          )
          .get(sessionId) as PromptRow | undefined) ?? null
      );
    },

    /** The Linear time of the session's newest stop, or null. */
    newestStopAt(sessionId: string): number | null {
      const row = db()
        .prepare(
          `SELECT MAX(linear_at) AS at FROM session_prompts WHERE session_id = ? AND kind = 'stop'`,
        )
        .get(sessionId) as { at: number | null };
      return row.at;
    },

    /**
     * The session's prompts that waited for its thread (or for its row) are
     * due now, and so are their acknowledgements.
     */
    wakeInbox(sessionId: string, now: number): void {
      wakeAll(db, sessionId, now);
    },

    /**
     * Sets the inbox lane's next deadline from what can run: the oldest
     * follow-up's (the ones after it wait for it), none while a stop waits
     * (the stop lane wakes it once the stop is done).
     */
    finishInbox(sessionId: string): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET inbox_due_at = CASE
              WHEN EXISTS (SELECT 1 ${OPEN}) THEN NULL ELSE (SELECT due_at ${OPEN}) END
          WHERE session_id = ?`,
        )
        .run(sessionId, "stop", sessionId, "message", sessionId);
    },

    /** The follow-ups that waited for a stop may go now. */
    wakeSends(sessionId: string, now: number): void {
      wake(db, "inbox_due_at", sessionId, now);
    },

    /** Sets the stop lane's next deadline: the oldest open stop's. */
    finishStops(sessionId: string): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET stop_due_at = (SELECT due_at ${OPEN}) WHERE session_id = ?`,
        )
        .run(sessionId, "stop", sessionId);
    },

    /**
     * A follow-up to a session a stop ended before its thread started starts
     * it again: back to `new`, acknowledged first if it never was, with the
     * stop cleared so the new work is mirrored and sent without waiting. The
     * stale horizon counts from the follow-up (`from`), not the first mention.
     */
    restartStopped(sessionId: string, from: number, now: number): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET state = 'new', stop_at = NULL,
            webhook_timestamp = MAX(webhook_timestamp, ?),
            ack_due_at = CASE WHEN ack_at IS NULL THEN ? END,
            start_due_at = CASE WHEN ack_at IS NULL THEN NULL ELSE ? END, updated_at = ?
          WHERE session_id = ? AND state = 'stopped'`,
        )
        .run(from, now, now, now, sessionId);
    },

    /** Sets the acknowledgement lane's next deadline: the earliest owed. */
    finishPromptAcks(sessionId: string): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET prompt_ack_due_at = (SELECT MIN(ack_due_at)
            FROM session_prompts WHERE session_id = ? AND ack_due_at IS NOT NULL)
          WHERE session_id = ?`,
        )
        .run(sessionId, sessionId);
    },

    /**
     * A stop for a session whose thread has not started: the session ends
     * `stopped` (no thread will start) if it is still in `from`, its open
     * follow-ups are dropped, and the stop owes `reply`. One transaction, so
     * the start lane's guarded claim (`new` → `starting`) and this never both
     * win. Returns whether it applied.
     */
    stopBeforeStart(
      sessionId: string,
      from: Extract<SessionState, "new" | "starting">,
      reply: (stopActivityId: string, dropped: number) => FinalActivity,
      now: number,
    ): boolean {
      const conn = db();
      return conn.transaction(() => {
        const stop = conn
          .prepare(`SELECT activity_id AS id, dropped ${OPEN}`)
          .get(sessionId, "stop") as { id: string; dropped: number } | undefined;
        if (stop === undefined) return false;
        // A question about the project ends with the session: a follow-up that
        // starts it again routes afresh rather than being taken as the answer.
        const ended = conn
          .prepare(
            `UPDATE agent_sessions SET state = 'stopped', ack_due_at = NULL, start_due_at = NULL,
              route_state = NULL, route_options = NULL, route_reply = NULL, route_select_at = NULL,
              updated_at = ? WHERE session_id = ? AND state = ?`,
          )
          .run(now, sessionId, from);
        if (ended.changes !== 1) return false;
        // Only what Linear wrote before the stop: a newer follow-up starts it again.
        const newest = conn
          .prepare(
            `SELECT MAX(linear_at) AS at FROM session_prompts WHERE session_id = ? AND kind = 'stop'
              AND status != 'done'`,
          )
          .get(sessionId) as { at: number };
        const dropped = dropBefore(db, sessionId, newest.at, now) + stop.dropped;
        conn
          .prepare(
            `UPDATE session_prompts SET status = 'done', outcome = 'stopped-before-start',
              due_at = NULL, updated_at = ? WHERE session_id = ? AND kind = 'stop' AND status != 'done'`,
          )
          .run(now, sessionId);
        oweReply(db, sessionId, reply(stop.id, dropped), now);
        // A newer follow-up that waited for the thread starts the session again.
        wakeAll(db, sessionId, now);
        return true;
      })();
    },

    /** The prompt is done with a reply it owes Linear (a stop's response, a notice). */
    doneWithReply(prompt: PromptRow, outcome: string, reply: FinalActivity, now: number): void {
      const conn = db();
      conn.transaction(() => {
        patchPrompt(db, prompt.activityId, { status: "done", outcome, dueAt: null }, now);
        oweReply(db, prompt.sessionId, reply, now);
      })();
    },

    /**
     * Before a bb call: the prompt is `sending`, with the thread's last seq.
     * A follow-up also ends what came before it in the mirror: a turn that
     * already ended no longer answers it (mirror.ts `finishDrain`), and a
     * stop's silence ends at that seq, so nothing from the stopped turn gets
     * out after it. Refused (false) when the prompt is done meanwhile, or a
     * stop Linear wrote after a follow-up arrived while the thread was read:
     * that stop dropped it.
     */
    markSending(prompt: PromptRow, fromSeq: number, now: number): boolean {
      const conn = db();
      return conn.transaction(() => {
        const marked = conn
          .prepare(
            `UPDATE session_prompts SET status = 'sending', send_from_seq = ?, updated_at = ?
            WHERE activity_id = ? AND status != 'done' AND (kind = 'stop' OR NOT EXISTS (
              SELECT 1 FROM session_prompts s WHERE s.session_id = session_prompts.session_id
                AND s.kind = 'stop' AND s.linear_at >= session_prompts.linear_at))`,
          )
          .run(fromSeq, now, prompt.activityId);
        if (marked.changes !== 1) return false;
        if (prompt.kind !== "message") return true;
        conn
          .prepare(
            `UPDATE agent_sessions SET
              turn_state = CASE WHEN stop_at IS NOT NULL OR turn_state IN ('done', 'failed')
                THEN 'none' ELSE turn_state END,
              cursor_seq = CASE WHEN stop_at IS NOT NULL THEN MAX(cursor_seq, ?) ELSE cursor_seq END,
              turn_message = CASE WHEN stop_at IS NOT NULL THEN NULL ELSE turn_message END,
              failed_text = CASE WHEN stop_at IS NOT NULL THEN NULL ELSE failed_text END,
              pump_done_gen = CASE WHEN stop_at IS NOT NULL THEN pump_gen ELSE pump_done_gen END,
              stop_at = NULL, updated_at = ?
            WHERE session_id = ?`,
          )
          .run(fromSeq, now, prompt.sessionId);
        return true;
      })();
    },
  };
}

/**
 * The replies the conversation owes Linear, and the answer to bb's project
 * question, which the plugin keeps from bb (router.ts).
 */
export function replyQueries(db: () => Database) {
  return {
    /** Owes `reply` once (by its key); the mirror posts it when the final slot is free. */
    oweReply: (sessionId: string, reply: FinalActivity, now: number) =>
      oweReply(db, sessionId, reply, now),

    /**
     * A follow-up that answers bb's project question, consumed here and never
     * passed to bb, in one transaction with its prompt row (recorded done, with
     * no acknowledgement, so a replay finds it):
     *
     * - `reply`: the session is waiting for the answer. Any message is the
     *   answer; the start lane matches it against the stored options.
     * - `late`: the session already chose (the question timed out, or posting
     *   it seemed to fail), and the message is exactly one of the options
     *   offered: a pick from the question's buttons, which must not reach bb.
     *
     * Null for anything else, which `insertPrompt` records as usual.
     */
    consumeSelectReply(prompt: NewPrompt, now: number): "reply" | "late" | null {
      if (prompt.kind !== "message" || prompt.body === null) return null;
      const conn = db();
      return conn.transaction(() => {
        const known = conn
          .prepare(`SELECT 1 FROM session_prompts WHERE activity_id = ?`)
          .get(prompt.activityId);
        if (known !== undefined) return null;
        const session = conn
          .prepare(
            `SELECT state, route_state AS routeState, route_options AS routeOptions,
              route_reply AS routeReply FROM agent_sessions WHERE session_id = ?`,
          )
          .get(prompt.sessionId) as
          | {
              state: string;
              routeState: string | null;
              routeOptions: string | null;
              routeReply: string | null;
            }
          | undefined;
        if (session === undefined || session.routeOptions === null) return null;
        const waiting =
          session.state === "new" &&
          session.routeState === "selecting" &&
          session.routeReply === null;
        const options = JSON.parse(session.routeOptions) as SelectOption[];
        const outcome = waiting
          ? ("reply" as const)
          : exactOption(prompt.body!, options) !== null
            ? ("late" as const)
            : null;
        if (outcome === null) return null;
        conn
          .prepare(
            `INSERT INTO session_prompts (activity_id, session_id, event_seq, kind, body, author,
              linear_at, status, outcome, created_at, updated_at)
            VALUES (?, ?, ?, 'message', ?, ?, ?, 'done', ?, ?, ?)`,
          )
          .run(
            prompt.activityId,
            prompt.sessionId,
            prompt.eventSeq,
            prompt.body,
            prompt.author,
            prompt.linearAt,
            outcome === "reply" ? "select-reply" : "select-late",
            now,
            now,
          );
        if (outcome === "reply") {
          conn
            .prepare(
              `UPDATE agent_sessions SET route_reply = ?, start_due_at = ?, updated_at = ?
              WHERE session_id = ?`,
            )
            .run(prompt.body, now, now, prompt.sessionId);
        }
        return outcome;
      })();
    },

    /**
     * Moves the session's oldest owed reply into its final slot when the slot
     * is free, in one transaction. Returns whether one moved.
     */
    slotReply(sessionId: string, now: number): boolean {
      const conn = db();
      return conn.transaction(() => {
        const next = conn
          .prepare(
            `SELECT key, body FROM session_replies WHERE session_id = ? AND state = 'owed'
            ORDER BY owed_at LIMIT 1`,
          )
          .get(sessionId) as { key: string; body: string } | undefined;
        if (next === undefined) return false;
        const slotted = conn
          .prepare(
            `UPDATE agent_sessions SET final_key = ?, final_body = ?, final_due_at = ?,
              updated_at = ? WHERE session_id = ? AND final_key IS NULL`,
          )
          .run(next.key, next.body, now, now, sessionId);
        if (slotted.changes !== 1) return false;
        conn.prepare(`UPDATE session_replies SET state = 'slotted' WHERE key = ?`).run(next.key);
        return true;
      })();
    },

    /** Linear has the final `key`: the slot is free and its reply, if any, posted. */
    finalPosted(sessionId: string, key: string, now: number): void {
      const conn = db();
      conn.transaction(() => {
        conn
          .prepare(
            `UPDATE agent_sessions SET final_key = NULL, final_body = NULL, final_due_at = NULL,
              updated_at = ? WHERE session_id = ? AND final_key = ?`,
          )
          .run(now, sessionId, key);
        conn.prepare(`UPDATE session_replies SET state = 'posted' WHERE key = ?`).run(key);
      })();
    },

    /** What the session's conversation still owes, for `status`. */
    conversationPending(sessionId: string): string[] {
      const rows = db()
        .prepare(
          `SELECT CASE WHEN status != 'done' THEN kind ELSE 'thought' END AS what
            FROM session_prompts WHERE session_id = ? AND (status != 'done' OR ack_due_at IS NOT NULL)
          UNION ALL SELECT 'reply' FROM session_replies WHERE session_id = ? AND state = 'owed'`,
        )
        .all(sessionId, sessionId) as Array<{ what: string }>;
      const names: Record<string, string> = {
        message: "follow-up",
        stop: "stop",
        thought: "follow-up thought",
        reply: "conversation reply",
      };
      return rows.map((row) => names[row.what] ?? row.what);
    },
  };
}
