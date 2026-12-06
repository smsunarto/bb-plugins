/**
 * The conversation half of the session state (migrations in store.ts):
 *
 * - `session_prompts`: one row per Linear `prompt` activity, keyed by its id,
 *   so a replayed `prompted` event finds its row and never acts twice. A row
 *   is a follow-up to pass on, an answer to a question, or a stop. Its status
 *   is written before and after each bb call: `sending` before
 *   `threads.send`, `answering` before `interactions.resolve`.
 * - `session_interactions`: one row per pending bb interaction of a session's
 *   thread, relayed to Linear as an elicitation, or answered by a notice that
 *   it waits in bb.
 *
 * Neither posts anything to Linear itself. What a row owes Linear (`reply_*`:
 * a stop's response, an elicitation, a notice) waits until the session's one
 * final slot is free and moves into it in one transaction (`slotReply`). The
 * mirror then posts it exactly once, as any other final.
 */
import type { FinalActivity, SessionState } from "./session-store.ts";
import type { Database } from "./store.ts";

/**
 * `pending`: to act on. `sending`: `threads.send` may have run; its marker is
 * looked for before any retry. `answering`: routed to `interactionId`, whose
 * resolve may have run. `done`: `outcome` says how it ended.
 */
export type PromptStatus = "pending" | "sending" | "answering" | "done";

export interface PromptRow {
  activityId: string;
  sessionId: string;
  eventSeq: number;
  kind: "message" | "stop";
  body: string | null;
  author: string | null;
  /** When Linear created the prompt, by Linear's clock. */
  linearAt: number;
  /** When bb recorded it, by bb's clock. */
  createdAt: number;
  status: PromptStatus;
  outcome: string | null;
  interactionId: string | null;
  /** The thread's events after this seq are searched for the follow-up's marker. */
  sendFromSeq: number | null;
  attempts: number;
  dueAt: number | null;
  ackAt: number | null;
  /** The acknowledging `thought` is owed and due then. */
  ackDueAt: number | null;
  ackAttempts: number;
  error: string | null;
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
    | "status"
    | "outcome"
    | "interactionId"
    | "sendFromSeq"
    | "attempts"
    | "dueAt"
    | "ackAt"
    | "ackDueAt"
    | "ackAttempts"
    | "error"
  >
>;

/** `open`: pending in bb. `resolved`: an answer from Linear resolved it. `gone`: bb no longer has it pending. */
export type InteractionStatus = "open" | "resolved" | "gone";

export interface InteractionRow {
  interactionId: string;
  sessionId: string;
  threadId: string;
  turnId: string | null;
  /** Relayed to Linear as an elicitation; otherwise only a notice went out. */
  relay: boolean;
  reason: string;
  /** What an answer needs (conversation.ts `AnswerSpec`), as JSON; null when not relayed. */
  spec: string | null;
  status: InteractionStatus;
  /**
   * When the post Linear accepted the elicitation from started, by bb's
   * clock (Linear has it no earlier); null until it has.
   */
  repliedAt: number | null;
}

export interface NewInteraction {
  interactionId: string;
  sessionId: string;
  threadId: string;
  turnId: string | null;
  relay: boolean;
  reason: string;
  spec: string | null;
  reply: FinalActivity;
}

const PROMPT_COLUMNS = `activity_id AS activityId, session_id AS sessionId, event_seq AS eventSeq,
  kind, body, author, linear_at AS linearAt, status, outcome, interaction_id AS interactionId,
  send_from_seq AS sendFromSeq, attempts, due_at AS dueAt, ack_at AS ackAt,
  ack_due_at AS ackDueAt, ack_attempts AS ackAttempts, error, created_at AS createdAt`;
const PROMPT_FIELDS: Record<keyof PromptPatch, string> = {
  status: "status",
  outcome: "outcome",
  interactionId: "interaction_id",
  sendFromSeq: "send_from_seq",
  attempts: "attempts",
  dueAt: "due_at",
  ackAt: "ack_at",
  ackDueAt: "ack_due_at",
  ackAttempts: "ack_attempts",
  error: "error",
};

const INTERACTION_COLUMNS = `interaction_id AS interactionId, session_id AS sessionId,
  thread_id AS threadId, turn_id AS turnId, relay, reason, spec, status, replied_at AS repliedAt`;

type RawInteraction = Omit<InteractionRow, "relay"> & { relay: number };
const toInteraction = (row: RawInteraction): InteractionRow => ({ ...row, relay: row.relay === 1 });

/** The sources a reply comes from. */
type ReplySource = "session_prompts" | "session_interactions";
const ID_COLUMN: Record<ReplySource, string> = {
  session_prompts: "activity_id",
  session_interactions: "interaction_id",
};

/** Statements both halves share. */
function shared(db: () => Database) {
  const patchPrompt = (activityId: string, patch: PromptPatch, now: number) => {
    const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
    db()
      .prepare(
        `UPDATE session_prompts SET ${[
          ...entries.map(([key]) => `${PROMPT_FIELDS[key as keyof PromptPatch]} = ?`),
          "updated_at = ?",
        ].join(", ")} WHERE activity_id = ?`,
      )
      .run(...entries.map(([, value]) => value as string | number | null), now, activityId);
  };

  /** Records what a row owes Linear, due as soon as the final slot is free. */
  const owe = (source: ReplySource, id: string, reply: FinalActivity, now: number) =>
    db()
      .prepare(
        `UPDATE ${source} SET reply_key = ?, reply_body = ?, reply_state = 'owed',
          reply_owed_at = ?, updated_at = ? WHERE ${ID_COLUMN[source]} = ?`,
      )
      .run(reply.key, reply.body, now, now, id);

  /** The mirror has something to post for the session: now. */
  const wakeMirror = (sessionId: string, now: number) =>
    db()
      .prepare(
        `UPDATE agent_sessions SET mirror_due_at = MIN(COALESCE(mirror_due_at, ?), ?)
        WHERE session_id = ?`,
      )
      .run(now, now, sessionId);

  /** Drops an open interaction's reply that is not in the final slot yet. */
  const close = (where: string, ...params: Array<string | number>) =>
    db()
      .prepare(
        `UPDATE session_interactions SET status = 'gone',
          reply_state = CASE WHEN reply_state = 'owed' THEN 'dropped' ELSE reply_state END
        WHERE status = 'open' AND ${where}`,
      )
      .run(...params);

  return { patchPrompt, owe, wakeMirror, close };
}

/** Prompts, and the stop that ends them. */
function promptQueries(db: () => Database) {
  const { patchPrompt, owe, wakeMirror, close } = shared(db);
  return {
    /** Records a prompt the first time Linear sends it; false when it was already here. */
    insertPrompt(prompt: NewPrompt, now: number): boolean {
      return (
        db()
          .prepare(
            `INSERT INTO session_prompts (activity_id, session_id, event_seq, kind, body, author,
              linear_at, due_at, ack_due_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (activity_id) DO NOTHING`,
          )
          .run(
            prompt.activityId,
            prompt.sessionId,
            prompt.eventSeq,
            prompt.kind,
            prompt.body,
            prompt.author,
            prompt.linearAt,
            now,
            prompt.kind === "message" ? now : null,
            now,
            now,
          ).changes === 1
      );
    },

    prompt(activityId: string): PromptRow | null {
      return (
        (db()
          .prepare(`SELECT ${PROMPT_COLUMNS} FROM session_prompts WHERE activity_id = ?`)
          .get(activityId) as PromptRow | undefined) ?? null
      );
    },

    /** The session's prompts with work left (a status, or an acknowledgement), oldest first. */
    openPrompts(sessionId: string): PromptRow[] {
      return db()
        .prepare(
          `SELECT ${PROMPT_COLUMNS} FROM session_prompts
          WHERE session_id = ? AND (status != 'done' OR ack_due_at IS NOT NULL) ORDER BY event_seq`,
        )
        .all(sessionId) as PromptRow[];
    },

    patchPrompt,

    /** Whether a stop for the session arrived, handled or not. */
    hasStop(sessionId: string): boolean {
      return (
        db()
          .prepare(`SELECT 1 FROM session_prompts WHERE session_id = ? AND kind = 'stop' LIMIT 1`)
          .get(sessionId) !== undefined
      );
    },

    /** The session has inbox work: due now. Prompts waiting for its thread wake too. */
    wakeInbox(sessionId: string, now: number): void {
      const conn = db();
      conn.transaction(() => {
        conn
          .prepare(
            `UPDATE session_prompts SET due_at = ?
            WHERE session_id = ? AND status != 'done' AND due_at IS NULL`,
          )
          .run(now, sessionId);
        conn
          .prepare(
            `UPDATE agent_sessions SET inbox_due_at = MIN(COALESCE(inbox_due_at, ?), ?)
            WHERE session_id = ? AND EXISTS (SELECT 1 FROM session_prompts
              WHERE session_id = ? AND (status != 'done' OR ack_due_at IS NOT NULL))`,
          )
          .run(now, now, sessionId, sessionId);
      })();
    },

    /**
     * Sets the inbox lane's next deadline from the prompts as they are now:
     * the earliest due step or acknowledgement. A prompt that waits for its
     * session's thread (`due_at` null) is woken by `wakeInbox`.
     */
    finishInbox(sessionId: string): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET inbox_due_at = (SELECT MIN(at) FROM (
              SELECT due_at AS at FROM session_prompts WHERE session_id = ? AND status != 'done'
              UNION ALL SELECT ack_due_at FROM session_prompts WHERE session_id = ?))
          WHERE session_id = ?`,
        )
        .run(sessionId, sessionId, sessionId);
    },

    /**
     * A stop for a session whose thread has not started: the session ends
     * `stopped` (no thread will start) if it is still in `from`, every prompt
     * not acted on yet is done, and the stop owes `reply`. One transaction, so
     * the start lane's guarded claim (`new` → `starting`) and this never both
     * win. Returns whether it applied.
     */
    stopBeforeStart(
      sessionId: string,
      from: Extract<SessionState, "new" | "starting">,
      reply: (stopActivityId: string, superseded: number) => FinalActivity,
      now: number,
    ): boolean {
      const conn = db();
      return conn.transaction(() => {
        const stop = conn
          .prepare(
            `SELECT activity_id AS id FROM session_prompts WHERE session_id = ? AND kind = 'stop'
              AND status != 'done' ORDER BY event_seq LIMIT 1`,
          )
          .get(sessionId) as { id: string } | undefined;
        if (stop === undefined) return false;
        const ended = conn
          .prepare(
            `UPDATE agent_sessions SET state = 'stopped', ack_due_at = NULL, start_due_at = NULL,
              updated_at = ? WHERE session_id = ? AND state = ?`,
          )
          .run(now, sessionId, from);
        if (ended.changes !== 1) return false;
        const superseded = conn
          .prepare(
            `UPDATE session_prompts SET status = 'done', outcome = 'superseded', due_at = NULL,
              ack_due_at = NULL, updated_at = ?
            WHERE session_id = ? AND kind = 'message' AND status != 'done'`,
          )
          .run(now, sessionId).changes;
        conn
          .prepare(
            `UPDATE session_prompts SET status = 'done', outcome = 'stopped-before-start',
              due_at = NULL, updated_at = ? WHERE session_id = ? AND kind = 'stop' AND status != 'done'`,
          )
          .run(now, sessionId);
        owe("session_prompts", stop.id, reply(stop.id, superseded), now);
        wakeMirror(sessionId, now);
        return true;
      })();
    },

    /**
     * Records the stop of a running thread as done, in one transaction: the
     * silence mark (`quietThrough`), the earlier follow-ups it supersedes,
     * its open interactions, and the response it owes. Returns how many
     * follow-ups it superseded.
     */
    finishStop(
      sessionId: string,
      stop: PromptRow,
      quietThrough: number,
      reply: (superseded: number) => FinalActivity,
      now: number,
    ): number {
      const conn = db();
      return conn.transaction(() => {
        conn
          .prepare(
            `UPDATE agent_sessions SET quiet_through_seq = ?, updated_at = ? WHERE session_id = ?`,
          )
          .run(quietThrough, now, sessionId);
        const superseded = conn
          .prepare(
            `UPDATE session_prompts SET status = 'done', outcome = 'superseded', due_at = NULL,
              ack_due_at = NULL, updated_at = ?
            WHERE session_id = ? AND kind = 'message' AND status = 'pending' AND event_seq < ?`,
          )
          .run(now, sessionId, stop.eventSeq).changes;
        // The stop's response answers the earlier prompts: an acknowledgement
        // after it would reopen a session that has stopped.
        conn
          .prepare(
            `UPDATE session_prompts SET ack_due_at = NULL WHERE session_id = ? AND event_seq < ?`,
          )
          .run(sessionId, stop.eventSeq);
        close("session_id = ?", sessionId);
        patchPrompt(stop.activityId, { status: "done", outcome: "stopped", dueAt: null }, now);
        owe("session_prompts", stop.activityId, reply(superseded), now);
        wakeMirror(sessionId, now);
        return superseded;
      })();
    },

    /** The prompt is done with a reply it owes Linear (a notice, or a question asked again). */
    doneWithReply(prompt: PromptRow, outcome: string, reply: FinalActivity, now: number): void {
      const conn = db();
      conn.transaction(() => {
        patchPrompt(prompt.activityId, { status: "done", outcome, dueAt: null }, now);
        owe("session_prompts", prompt.activityId, reply, now);
        wakeMirror(prompt.sessionId, now);
      })();
    },
  };
}

/** Interactions, and the replies the conversation owes Linear. */
function interactionQueries(db: () => Database) {
  const { owe, wakeMirror, close } = shared(db);
  return {
    /** Records a pending interaction the first time it is seen, owing its elicitation or notice. */
    insertInteraction(interaction: NewInteraction, now: number): boolean {
      const conn = db();
      return conn.transaction(() => {
        const inserted =
          conn
            .prepare(
              `INSERT INTO session_interactions (interaction_id, session_id, thread_id, turn_id,
                relay, reason, spec, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (interaction_id) DO NOTHING`,
            )
            .run(
              interaction.interactionId,
              interaction.sessionId,
              interaction.threadId,
              interaction.turnId,
              interaction.relay ? 1 : 0,
              interaction.reason,
              interaction.spec,
              now,
              now,
            ).changes === 1;
        if (inserted) {
          owe("session_interactions", interaction.interactionId, interaction.reply, now);
          wakeMirror(interaction.sessionId, now);
        }
        return inserted;
      })();
    },

    interaction(interactionId: string): InteractionRow | null {
      const row = db()
        .prepare(`SELECT ${INTERACTION_COLUMNS} FROM session_interactions WHERE interaction_id = ?`)
        .get(interactionId) as RawInteraction | undefined;
      return row === undefined ? null : toInteraction(row);
    },

    openInteractions(sessionId: string): InteractionRow[] {
      return (
        db()
          .prepare(
            `SELECT ${INTERACTION_COLUMNS} FROM session_interactions
            WHERE session_id = ? AND status = 'open' ORDER BY created_at`,
          )
          .all(sessionId) as RawInteraction[]
      ).map(toInteraction);
    },

    /**
     * The relayed interaction a prompt answers: open, its elicitation accepted
     * by Linear at or before the prompt was written, newest first. A prompt
     * written before the question reached Linear is a follow-up, not an answer.
     */
    answerable(sessionId: string, linearAt: number): InteractionRow | null {
      const row = db()
        .prepare(
          `SELECT ${INTERACTION_COLUMNS} FROM session_interactions
          WHERE session_id = ? AND status = 'open' AND relay = 1 AND replied_at IS NOT NULL
            AND replied_at <= ? ORDER BY replied_at DESC LIMIT 1`,
        )
        .get(sessionId, linearAt) as RawInteraction | undefined;
      return row === undefined ? null : toInteraction(row);
    },

    setInteractionStatus(interactionId: string, status: InteractionStatus, now: number): void {
      if (status === "gone") {
        close("interaction_id = ?", interactionId);
        return;
      }
      db()
        .prepare(
          `UPDATE session_interactions SET status = ?, updated_at = ? WHERE interaction_id = ?`,
        )
        .run(status, now, interactionId);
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
            `SELECT source, id, key, body FROM (
              SELECT 'session_prompts' AS source, activity_id AS id, reply_key AS key,
                reply_body AS body, reply_owed_at AS at FROM session_prompts
                WHERE session_id = ? AND reply_state = 'owed'
              UNION ALL
              SELECT 'session_interactions', interaction_id, reply_key, reply_body, reply_owed_at
                FROM session_interactions WHERE session_id = ? AND reply_state = 'owed')
            ORDER BY at LIMIT 1`,
          )
          .get(sessionId, sessionId) as
          | { source: ReplySource; id: string; key: string; body: string }
          | undefined;
        if (next === undefined) return false;
        const slotted = conn
          .prepare(
            `UPDATE agent_sessions SET final_key = ?, final_body = ?, final_due_at = ?,
              updated_at = ? WHERE session_id = ? AND final_key IS NULL`,
          )
          .run(next.key, next.body, now, now, sessionId);
        if (slotted.changes !== 1) return false;
        conn
          .prepare(
            `UPDATE ${next.source} SET reply_state = 'slotted', updated_at = ?
            WHERE ${ID_COLUMN[next.source]} = ?`,
          )
          .run(now, next.id);
        return true;
      })();
    },

    /**
     * Linear has the final `key`, posted from `sentAt` on: the slot is free
     * and the row that owed it records when, in one transaction, so a
     * question is never left without the time an answer is matched against.
     */
    finalPosted(sessionId: string, key: string, sentAt: number, now: number): void {
      const conn = db();
      conn.transaction(() => {
        conn
          .prepare(
            `UPDATE agent_sessions SET final_key = NULL, final_body = NULL, final_due_at = NULL,
              updated_at = ? WHERE session_id = ? AND final_key = ?`,
          )
          .run(now, sessionId, key);
        for (const source of ["session_prompts", "session_interactions"] as const) {
          conn
            .prepare(
              `UPDATE ${source} SET reply_state = 'posted', replied_at = ?, updated_at = ?
              WHERE session_id = ? AND reply_key = ? AND reply_state = 'slotted'`,
            )
            .run(sentAt, now, sessionId, key);
        }
      })();
    },

    /**
     * A follow-up is about to reach the thread: a turn that already ended no
     * longer answers what comes next, so a failure before the new turn starts
     * is reported (mirror.ts `finishDrain`). Called before the send, since bb
     * may report that failure before the send returns.
     */
    followUpSending(sessionId: string, now: number): void {
      db()
        .prepare(
          `UPDATE agent_sessions SET turn_state = 'none', updated_at = ?
          WHERE session_id = ? AND turn_state IN ('done', 'failed')`,
        )
        .run(now, sessionId);
    },

    /** What the session's conversation still owes, for `status`. */
    conversationPending(sessionId: string): string[] {
      const rows = db()
        .prepare(
          `SELECT kind, status, ack_due_at AS ackDueAt, reply_state AS reply FROM session_prompts
          WHERE session_id = ? AND (status != 'done' OR ack_due_at IS NOT NULL
            OR reply_state IN ('owed', 'slotted'))
          UNION ALL SELECT 'interaction', status, NULL, reply_state FROM session_interactions
          WHERE session_id = ? AND reply_state IN ('owed', 'slotted')`,
        )
        .all(sessionId, sessionId) as Array<{
        kind: string;
        status: string;
        ackDueAt: number | null;
        reply: string | null;
      }>;
      const out: string[] = [];
      for (const row of rows) {
        if (row.kind === "interaction") out.push("question or notice");
        else if (row.status !== "done") out.push(row.kind === "stop" ? "stop" : "follow-up");
        else if (row.reply === "owed" || row.reply === "slotted") out.push(`${row.kind} reply`);
        if (row.kind !== "interaction" && row.ackDueAt !== null) out.push("follow-up thought");
      }
      return out;
    },
  };
}

export function conversationQueries(db: () => Database) {
  return { ...promptQueries(db), ...interactionQueries(db) };
}
