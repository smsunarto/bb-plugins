/**
 * The inbox lane's step for one session: what Linear's users said, acted on in
 * bb. It has its own lane (session-runtime.ts), so a stop or a follow-up never
 * waits behind the mirror reading a busy thread or posting to Linear.
 *
 * - **Stop** goes first, ahead of any follow-up. The session is marked silent
 *   before `threads.stop` (so no step or final of the stopped turn gets out
 *   while the stop is in flight), then the mark narrows to the thread's last
 *   event once the stop went through. Follow-ups received before the stop and
 *   not passed on yet are dropped, and the stop's response says so: sending
 *   them after the stop would restart the work the user just stopped.
 * - **Follow-up**: `threads.send` with `steer-if-active`, so a running turn
 *   takes it and an idle thread starts a new turn. The message carries a
 *   marker (conversation.ts `followUpMarker`); the prompt is `sending` before
 *   the call, and any later attempt first looks for that marker in the
 *   thread's sent and queued messages. So a restart or a failed answer never
 *   sends it twice. Follow-ups go in Linear's order: one that waits holds the
 *   ones after it.
 * - **Answer**: a prompt Linear wrote after one of the session's relayed
 *   questions reached it resolves that question (`interactions.resolve`). The
 *   prompt is `answering` before the call; a retry, or a restart, asks bb
 *   whether the question is still pending before resolving again. If bb no
 *   longer has it pending (answered in bb, or its turn ended), the reply is
 *   passed on as a follow-up instead, so it is never lost.
 * - **Acknowledgement**: each follow-up or answer gets a `thought` within
 *   seconds (Linear shows a prompt as unanswered otherwise), posted once
 *   under an id its key fixes, as the session's first acknowledgement is.
 *
 * What a prompt owes Linear besides that (a stop's response, a question asked
 * again, a notice) waits on its row and goes through the session's final slot
 * (conversation-store.ts `slotReply`, mirror.ts).
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { redact } from "./activities.ts";
import { postActivity } from "./agent-api.ts";
import {
  ackBody,
  answerRefused,
  askAgain,
  followUpMarker,
  followUpText,
  resolutionFor,
  stopReply,
  undeliverable,
} from "./conversation.ts";
import type { InteractionRow, PromptRow } from "./conversation-store.ts";
import type { SessionRow } from "./session-store.ts";
import { STALE_HORIZON_MS } from "./sessions.ts";
import { backoffMs, errorText, fromLinear } from "./steps.ts";
import type { Store } from "./store.ts";

/** Retries of a bb call (send, stop, resolve): 2 s, 6 s, 18 s … at most a minute. */
const RETRY = { base: 2_000, max: 60_000 };
/** Acknowledgement retries: 1 s, 3 s, 9 s … at most a minute, as the session's first one. */
const ACK_RETRY = { base: 1_000, max: 60_000 };
/** Resolves bb refuses while the question is still pending, before the answer is given up. */
const RESOLVE_ATTEMPTS = 5;
/** Pages of sent messages searched for a follow-up's marker. */
const MARKER_PAGES = 20;
/** Before the stop's last event is known, everything is silent. */
const SILENT = Number.MAX_SAFE_INTEGER;

export interface InboxDeps {
  sdk: Pick<BbPluginApi["sdk"], "threads">;
  store: Store;
  now: () => number;
  /** Secret values that must never reach Linear. */
  secrets: () => readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const texts = (input: unknown): string[] =>
  Array.isArray(input)
    ? input.flatMap((part) => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
    : [];

/** Order-independent equality, for a resolution bb echoes back. */
const sameJson = (a: unknown, b: unknown): boolean => {
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => sameJson(value, b[index]))
    );
  }
  if (isRecord(a) && isRecord(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => sameJson(a[key], b[key]));
  }
  return a === b;
};

export function sessionInbox(deps: InboxDeps) {
  const { store, now, sdk } = deps;

  const retry = (prompt: PromptRow, error: unknown, what: string) =>
    Effect.gen(function* () {
      const message = `${what}: ${errorText(error)}`;
      store.patchPrompt(
        prompt.activityId,
        {
          attempts: prompt.attempts + 1,
          dueAt: now() + backoffMs(prompt.attempts, RETRY.base, RETRY.max),
          error: message,
        },
        now(),
      );
      const log = prompt.attempts === 0 ? Effect.logWarning : Effect.logDebug;
      yield* log(`Linear prompt ${prompt.activityId}: ${message}; retrying`);
    });

  /** Whether the follow-up's marker is in the thread's sent or queued messages. */
  const alreadySent = (threadId: string, prompt: PromptRow) =>
    Effect.tryPromise(async () => {
      const marker = followUpMarker(prompt.activityId);
      let after = prompt.sendFromSeq ?? 0;
      for (let page = 0; page < MARKER_PAGES; page += 1) {
        const events = (await sdk.threads.events.list({
          threadId,
          afterSeq: String(after),
          order: "asc",
          limit: "100",
          types: ["client/turn/requested"],
        })) as unknown as Array<{ seq: number; data: unknown }>;
        for (const event of events) {
          if (
            texts(isRecord(event.data) ? event.data.input : null).some((t) => t.includes(marker))
          ) {
            return true;
          }
          after = Math.max(after, Number(event.seq));
        }
        if (events.length < 100) break;
      }
      const queued = await sdk.threads.queuedMessages.list({ threadId });
      return queued.some((row) => texts(row.content).some((t) => t.includes(marker)));
    });

  /** Stops the running thread and records the stop (see the module comment). */
  const stopRunning = (session: SessionRow & { threadId: string }, stop: PromptRow) =>
    Effect.gen(function* () {
      store.patchSession(session.sessionId, { quietThroughSeq: SILENT }, now());
      const stopped = yield* Effect.tryPromise(() =>
        sdk.threads.stop({ threadId: session.threadId }),
      ).pipe(Effect.result);
      if (stopped._tag === "Failure")
        return yield* retry(stop, stopped.failure, "stopping the thread");
      const last = yield* Effect.tryPromise(
        () =>
          sdk.threads.events.list({
            threadId: session.threadId,
            order: "desc",
            limit: "1",
          }) as unknown as Promise<Array<{ seq: number }>>,
      ).pipe(Effect.result);
      if (last._tag === "Failure") {
        return yield* retry(stop, last.failure, "reading the stopped thread");
      }
      const through = Math.max(Number(last.success[0]?.seq ?? 0), session.cursorSeq);
      const superseded = store.finishStop(
        session.sessionId,
        stop,
        through,
        (count) =>
          stopReply(
            stop.activityId,
            stopped.success.status === "stopping" ? "stopping" : "running",
            count,
          ),
        now(),
      );
      yield* Effect.logInfo(
        `Linear session ${session.sessionId}: stopped thread ${session.threadId} (status ${stopped.success.status})${superseded > 0 ? `; ${superseded} follow-up(s) superseded` : ""}`,
      );
    });

  /**
   * Before a stop supersedes the follow-ups that wait: one whose send may have
   * run (`sending`) is looked up, so a sent one counts as sent and only one
   * that never went is dropped. Returns false when the lookup failed (the
   * stop retries).
   */
  const settleSending = (session: SessionRow, stop: PromptRow) =>
    Effect.gen(function* () {
      if (session.threadId === null) return true;
      for (const prompt of store.openPrompts(session.sessionId)) {
        if (prompt.kind !== "message" || prompt.status !== "sending") continue;
        const found = yield* alreadySent(session.threadId, prompt).pipe(Effect.result);
        if (found._tag === "Failure") {
          yield* retry(stop, found.failure, "checking a follow-up before the stop");
          return false;
        }
        store.patchPrompt(
          prompt.activityId,
          found.success ? { status: "done", outcome: "sent", dueAt: null } : { status: "pending" },
          now(),
        );
      }
      return true;
    });

  const handleStop = (session: SessionRow, stop: PromptRow) =>
    Effect.gen(function* () {
      if (session.state === "new") {
        const reply = (id: string, count: number) => stopReply(id, "before-start", count);
        if (store.stopBeforeStart(session.sessionId, "new", reply, now())) return;
      }
      const fresh = store.session(session.sessionId) ?? session;
      if (fresh.state === "starting" || fresh.state === "new") {
        // The spawn is in flight: the start lane cancels it or the stop
        // follows it as soon as the thread exists (`wakeInbox`).
        store.patchPrompt(stop.activityId, { dueAt: null }, now());
        return;
      }
      if (fresh.state === "running" && fresh.threadId !== null && !fresh.threadGone) {
        return yield* stopRunning({ ...fresh, threadId: fresh.threadId }, stop);
      }
      // No thread started (the spawn failed or came too late), or it is gone.
      const what =
        fresh.state === "failed" || fresh.state === "expired" ? "before-start" : "nothing";
      store.finishStop(
        fresh.sessionId,
        stop,
        fresh.quietThroughSeq ?? fresh.cursorSeq,
        (count) => stopReply(stop.activityId, what, count),
        now(),
      );
    });

  /** Passes a follow-up on, once. Returns whether the prompt is settled. */
  const send = (session: SessionRow & { threadId: string }, prompt: PromptRow) =>
    Effect.gen(function* () {
      if (prompt.status === "sending") {
        const found = yield* alreadySent(session.threadId, prompt).pipe(Effect.result);
        if (found._tag === "Failure") {
          yield* retry(prompt, found.failure, "checking an earlier send");
          return false;
        }
        if (found.success) {
          store.patchPrompt(
            prompt.activityId,
            { status: "done", outcome: "sent", dueAt: null },
            now(),
          );
          return true;
        }
      } else {
        store.patchPrompt(
          prompt.activityId,
          { status: "sending", sendFromSeq: prompt.sendFromSeq ?? session.cursorSeq },
          now(),
        );
      }
      store.followUpSending(session.sessionId, now());
      const sent = yield* Effect.tryPromise(() =>
        sdk.threads.send({
          threadId: session.threadId,
          mode: "steer-if-active",
          input: [{ type: "text", text: followUpText(prompt), mentions: [] }],
        }),
      ).pipe(Effect.result);
      if (sent._tag === "Failure") {
        // Still `sending`: the next attempt looks for the marker first.
        yield* retry(
          { ...prompt, sendFromSeq: prompt.sendFromSeq ?? session.cursorSeq },
          sent.failure,
          "passing the follow-up on",
        );
        return false;
      }
      store.patchPrompt(
        prompt.activityId,
        { status: "done", outcome: sent.success.delivery, dueAt: null, error: null },
        now(),
      );
      yield* Effect.logInfo(
        `Linear session ${session.sessionId}: follow-up ${prompt.activityId} ${sent.success.delivery}`,
      );
      return true;
    });

  /**
   * Resolves the question `prompt` answers. A question bb no longer has
   * pending sends the reply on as a follow-up instead. Returns whether the
   * prompt is settled.
   */
  const answer = (
    session: SessionRow & { threadId: string },
    prompt: PromptRow,
    interaction: InteractionRow,
  ) =>
    Effect.gen(function* () {
      const outcome = resolutionFor(interaction, prompt.body ?? "");
      if (outcome.kind === "unmatched") {
        store.patchPrompt(prompt.activityId, { ackDueAt: null }, now());
        store.doneWithReply(
          prompt,
          "unmatched",
          askAgain(prompt.activityId, outcome.options, deps.secrets()),
          now(),
        );
        return true;
      }
      store.patchPrompt(
        prompt.activityId,
        { status: "answering", interactionId: interaction.interactionId },
        now(),
      );
      const target = { threadId: session.threadId, interactionId: interaction.interactionId };
      const resolved = yield* Effect.tryPromise(() =>
        sdk.threads.interactions.resolve({ ...target, resolution: outcome.resolution }),
      ).pipe(Effect.result);
      if (resolved._tag === "Success") return settleAnswer(prompt, interaction);
      // Did it land anyway (an earlier attempt), or is the question gone?
      const current = yield* Effect.tryPromise(() => sdk.threads.interactions.get(target)).pipe(
        Effect.result,
      );
      if (current._tag === "Failure") {
        yield* retry(prompt, resolved.failure, "answering the question");
        return false;
      }
      const row = current.success as { status: string; resolution: unknown };
      if (row.status === "resolved" && sameJson(row.resolution, outcome.resolution)) {
        return settleAnswer(prompt, interaction);
      }
      if (row.status === "pending" || row.status === "resolving") {
        if (prompt.attempts + 1 < RESOLVE_ATTEMPTS) {
          yield* retry(prompt, resolved.failure, "answering the question");
          return false;
        }
        store.doneWithReply(
          prompt,
          "refused",
          answerRefused(
            prompt.activityId,
            session.threadUrl,
            redact(errorText(resolved.failure), deps.secrets()),
          ),
          now(),
        );
        yield* Effect.logError(
          `Linear session ${session.sessionId}: bb refused the answer ${prompt.activityId}: ${errorText(resolved.failure)}`,
        );
        return true;
      }
      // Answered in bb, or its turn ended: pass the reply on as a follow-up.
      store.setInteractionStatus(interaction.interactionId, "gone", now());
      store.patchPrompt(
        prompt.activityId,
        { status: "pending", interactionId: null, attempts: 0 },
        now(),
      );
      return yield* send(session, store.prompt(prompt.activityId) ?? prompt);
    });

  const settleAnswer = (prompt: PromptRow, interaction: InteractionRow) => {
    store.setInteractionStatus(interaction.interactionId, "resolved", now());
    store.patchPrompt(
      prompt.activityId,
      { status: "done", outcome: "answered", dueAt: null, error: null },
      now(),
    );
    return Effect.as(
      Effect.logInfo(
        `Linear session ${prompt.sessionId}: answered ${interaction.interactionId} from ${prompt.activityId}`,
      ),
      true,
    );
  };

  /** Acts on one follow-up or answer. Returns whether later ones may go (order is kept). */
  const handleMessage = (session: SessionRow, prompt: PromptRow) =>
    Effect.gen(function* () {
      if (session.state === "new" || session.state === "starting") {
        // Waits for the thread; `wakeInbox` brings it back once it runs.
        store.patchPrompt(prompt.activityId, { dueAt: null }, now());
        return false;
      }
      if (session.state !== "running" || session.threadId === null || session.threadGone) {
        store.patchPrompt(prompt.activityId, { ackDueAt: null }, now());
        store.doneWithReply(
          prompt,
          "undeliverable",
          undeliverable(prompt.activityId, session.threadGone ? "ended" : session.state),
          now(),
        );
        return true;
      }
      const running = { ...session, threadId: session.threadId };
      if (prompt.status === "answering" && prompt.interactionId !== null) {
        const interaction = store.interaction(prompt.interactionId);
        if (interaction !== null) return yield* answer(running, prompt, interaction);
      }
      if (prompt.status === "pending") {
        const interaction = store.answerable(session.sessionId, prompt.linearAt);
        if (interaction !== null) return yield* answer(running, prompt, interaction);
      }
      return yield* send(running, prompt);
    });

  /** Posts the acknowledging thought of each prompt that owes one, once. */
  const acknowledge = (session: SessionRow, prompt: PromptRow) =>
    Effect.gen(function* () {
      const settled = prompt.status === "done";
      const outcome = prompt.outcome ?? "";
      // A reply, an error or a question posted since answers it already: an
      // acknowledgement after that would reopen the session for nothing.
      const answered =
        session.lastActivityAt !== null &&
        session.lastActivityAt >= prompt.createdAt &&
        ["response", "error", "elicitation"].includes(session.lastActivityType ?? "");
      if (
        answered ||
        now() - prompt.linearAt > STALE_HORIZON_MS ||
        (settled && !["sent", "queued", "answered"].includes(outcome))
      ) {
        // Too late to matter, or a reply answers it instead.
        store.patchPrompt(prompt.activityId, { ackDueAt: null }, now());
        return;
      }
      const body =
        outcome === "answered" || prompt.status === "answering"
          ? ackBody.answer
          : session.state === "new" || session.state === "starting"
            ? ackBody.waiting
            : ackBody.sent;
      const posted = yield* postActivity(session.organizationId, {
        sessionId: session.sessionId,
        key: `prompt:${prompt.activityId}`,
        content: { type: "thought", body },
      }).pipe(
        Effect.mapError((error) => fromLinear(error, "acknowledging a follow-up")),
        Effect.result,
      );
      if (posted._tag === "Success") {
        store.patchPrompt(prompt.activityId, { ackAt: now(), ackDueAt: null }, now());
        store.recordActivity(session.sessionId, "thought", now());
        return;
      }
      const error = posted.failure;
      store.patchPrompt(
        prompt.activityId,
        {
          ackAttempts: prompt.ackAttempts + 1,
          ackDueAt:
            now() +
            (error.retryAfterMs ?? backoffMs(prompt.ackAttempts, ACK_RETRY.base, ACK_RETRY.max)),
        },
        now(),
      );
      if (prompt.ackAttempts === 0) {
        yield* Effect.logWarning(`Linear prompt ${prompt.activityId}: ${error.message}; retrying`);
      }
    });

  const due = (at: number | null) => at !== null && at <= now();

  const openStop = (sessionId: string) =>
    store
      .openPrompts(sessionId)
      .find((prompt) => prompt.kind === "stop" && prompt.status !== "done");

  /** A due stop, ahead of everything else. */
  const stops = (sessionId: string) =>
    Effect.gen(function* () {
      const stop = openStop(sessionId);
      const session = store.session(sessionId);
      if (stop === undefined || !due(stop.dueAt) || session === null) return;
      if (yield* settleSending(session, stop)) yield* handleStop(session, stop);
    });

  /**
   * Due follow-ups and answers, in Linear's order: one that waits holds the
   * ones after it. They all wait behind a stop that waits, which will
   * supersede them.
   */
  const messages = (sessionId: string) =>
    Effect.gen(function* () {
      if (openStop(sessionId) !== undefined) return;
      const waiting = store
        .openPrompts(sessionId)
        .filter((prompt) => prompt.kind === "message" && prompt.status !== "done");
      for (const prompt of waiting) {
        const session = store.session(sessionId);
        if (session === null || !due(prompt.dueAt)) return;
        const current = store.prompt(prompt.activityId) ?? prompt;
        if (!(yield* handleMessage(session, current))) return;
      }
    });

  const acknowledgements = (sessionId: string) =>
    Effect.gen(function* () {
      const owed = store
        .openPrompts(sessionId)
        .filter((prompt) => prompt.kind === "message" && due(prompt.ackDueAt));
      for (const prompt of owed) {
        const session = store.session(sessionId);
        if (session !== null) yield* acknowledge(session, prompt);
      }
    });

  /** The inbox lane's step. Sets the lane's next deadline before it returns. */
  const step = (row: SessionRow) =>
    Effect.gen(function* () {
      yield* stops(row.sessionId);
      yield* messages(row.sessionId);
      yield* acknowledgements(row.sessionId);
    }).pipe(
      Effect.catchDefect((defect) =>
        Effect.logError(`Linear session ${row.sessionId} (inbox) crashed: ${errorText(defect)}`),
      ),
      Effect.ensuring(Effect.sync(() => store.finishInbox(row.sessionId))),
    );

  return { step };
}
