/**
 * What Linear's users said, acted on in bb, in two lanes of their own
 * (session-runtime.ts), so neither waits behind the mirror:
 *
 * - **The stop lane** (`stopStep`) stops the thread. It never waits for a
 *   send in flight: a follow-up that lands after the stop is stopped again.
 * - **The inbox lane** (`step`) sends follow-ups, in Linear's order, a few
 *   per step, and none while a stop waits.
 * - **The acknowledgement lane** (`acknowledgements`) posts each follow-up's
 *   `thought` and needs nothing from bb, so a slow bb call never delays it.
 *
 * **Stop** is session-wide. Ingest already dropped the follow-ups Linear
 * wrote before it and silenced the mirror (conversation-store.ts). Here, the
 * ones still waiting in bb's queue are deleted from it, `threads.stop` stops
 * the thread, and the stop owes one response. Before
 * the call the stop is `sending` with the thread's last seq; a retry after a
 * restart first looks after that seq for the interruption, or for a newer
 * turn, which it must not stop.
 *
 * **Follow-up**: `threads.send` with `steer-if-active`, so a running turn
 * takes it and an idle thread starts a new turn. The message carries a
 * marker (conversation.ts `followUpMarker`), and the prompt is `sending`,
 * with the thread's last seq, before the call. A retry first looks for the
 * marker in the queued messages, then in the requests after that seq (a
 * queued message only moves to the requests), so it never sends twice; a
 * search it cannot finish is tried again later rather than taken as unsent.
 * The first follow-up after a stop waits until the stopped turn has ended,
 * then ends the mirror's silence at that seq.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { postActivity } from "./agent-api.ts";
import { ackBody, followUpMarker, followUpText, stopReply, undeliverable } from "./conversation.ts";
import type { PromptRow } from "./conversation-store.ts";
import { redactInbound } from "./inbound-redact.ts";
import type { SessionRow } from "./session-store.ts";
import { STALE_HORIZON_MS } from "./sessions.ts";
import { backoffMs, errorText, fromLinear } from "./steps.ts";
import type { Store } from "./store.ts";

/** Retries of a bb call (send, stop): 2 s, 6 s, 18 s … at most a minute. */
const RETRY = { base: 2_000, max: 60_000 };
/** Acknowledgement retries: 1 s, 3 s, 9 s … at most a minute, as the session's first one. */
const ACK_RETRY = { base: 1_000, max: 60_000 };
/** Follow-ups sent per step; a stop that arrives meanwhile goes before the rest. */
const MAX_SENDS = 3;
/** Pages of events searched after a call's seq; a longer search is tried again later. */
const SEARCH_PAGES = 5;
const PAGE = 100;

export interface InboxDeps {
  sdk: Pick<BbPluginApi["sdk"], "threads">;
  store: Store;
  now: () => number;
  /** Secret values redacted from what Linear's users wrote (inbound-redact.ts). */
  secrets: () => readonly string[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const texts = (input: unknown): string[] =>
  Array.isArray(input)
    ? input.flatMap((part) => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
    : [];

type Event = { seq: number; type: string; data: unknown };
type EventTypes = NonNullable<
  Parameters<InboxDeps["sdk"]["threads"]["events"]["list"]>[0]["types"]
>;

export function sessionInbox(deps: InboxDeps) {
  const { store, now, sdk } = deps;
  /**
   * The follow-up's author and body redacted again at delivery, each on its
   * own: a row an earlier version stored kept them as Linear sent them, and
   * the marker `followUpText` adds must stay intact.
   */
  const redactedPrompt = (prompt: PromptRow) => {
    const secrets = deps.secrets();
    return {
      activityId: prompt.activityId,
      author: prompt.author === null ? null : redactInbound(prompt.author, secrets),
      body: prompt.body === null ? null : redactInbound(prompt.body, secrets),
    };
  };
  /** Follow-ups whose `threads.send` is running now: a stop leaves them to finish. */
  const inFlight = new Set<string>();

  const retry = (prompt: PromptRow, error: unknown, what: string) =>
    Effect.gen(function* () {
      const message = `${what}: ${errorText(error)}`;
      store.patchPrompt(
        prompt.activityId,
        {
          attempts: prompt.attempts + 1,
          dueAt: now() + backoffMs(prompt.attempts, RETRY.base, RETRY.max),
        },
        now(),
      );
      const log = prompt.attempts === 0 ? Effect.logWarning : Effect.logDebug;
      yield* log(`Linear prompt ${prompt.activityId}: ${message}; retrying`);
      return false;
    });

  /** The thread's last event seq. */
  const lastSeq = (threadId: string) =>
    Effect.tryPromise(async () => {
      const [last] = (await sdk.threads.events.list({
        threadId,
        order: "desc",
        limit: 1,
      })) as unknown as Event[];
      return Number(last?.seq ?? 0);
    });

  /** The thread's events of `types` after `afterSeq`; fails when there are too many to read. */
  const eventsAfter = (threadId: string, afterSeq: number, types: EventTypes) =>
    Effect.tryPromise(async () => {
      const found: Event[] = [];
      let after = afterSeq;
      for (let page = 0; page < SEARCH_PAGES; page += 1) {
        const events = (await sdk.threads.events.list({
          threadId,
          afterSeq: after,
          order: "asc",
          limit: PAGE,
          types,
        })) as unknown as Event[];
        found.push(...events);
        if (events.length < PAGE) return found;
        after = Number(events.at(-1)?.seq ?? after);
      }
      throw new Error(`more than ${SEARCH_PAGES * PAGE} events to check`);
    });

  /** Whether the follow-up reached the thread: queued first, then sent. */
  const alreadySent = (threadId: string, prompt: PromptRow) =>
    Effect.gen(function* () {
      const marker = followUpMarker(prompt.activityId);
      const queued = yield* Effect.tryPromise(() => sdk.threads.queuedMessages.list({ threadId }));
      if (queued.some((row) => texts(row.content).some((t) => t.includes(marker)))) return true;
      const sent = yield* eventsAfter(threadId, prompt.sendFromSeq ?? 0, ["client/turn/requested"]);
      return sent.some((event) =>
        texts(isRecord(event.data) ? event.data.input : null).some((t) => t.includes(marker)),
      );
    });

  /**
   * Deletes the follow-ups written before `stop` that wait in bb's queue (a
   * question was pending, say), so none starts a turn after the stop.
   * Returns the stop with its count.
   */
  const dropQueued = (threadId: string, stop: PromptRow) =>
    Effect.gen(function* () {
      const queued = yield* Effect.tryPromise(() => sdk.threads.queuedMessages.list({ threadId }));
      let dropped = 0;
      for (const message of queued) {
        const id = /\(Linear activity ([^)]+)\)/.exec(texts(message.content).join("\n"))?.[1];
        const prompt = id === undefined ? null : store.prompt(id);
        if (prompt === null || prompt.sessionId !== stop.sessionId) continue;
        if (prompt.linearAt >= stop.linearAt) continue;
        yield* Effect.tryPromise(() =>
          sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: message.id }),
        );
        store.patchPrompt(prompt.activityId, { outcome: "dropped", ackDueAt: null }, now());
        dropped += 1;
      }
      if (dropped === 0) return stop;
      store.patchPrompt(stop.activityId, { dropped: stop.dropped + dropped }, now());
      return { ...stop, dropped: stop.dropped + dropped };
    });

  /** Stops the running thread once (see the module comment). */
  const stopRunning = (session: SessionRow & { threadId: string }, stop: PromptRow) =>
    Effect.gen(function* () {
      const { threadId } = session;
      if (stop.status === "sending") {
        const after = yield* eventsAfter(threadId, stop.sendFromSeq ?? 0, [
          "system/thread/interrupted",
          "turn/started",
        ]).pipe(Effect.result);
        if (after._tag === "Failure") return yield* retry(stop, after.failure, "checking a stop");
        if (after.success.length > 0) {
          store.doneWithReply(
            stop,
            "stopped",
            stopReply(stop.activityId, "running", stop.dropped),
            now(),
          );
          return true;
        }
      }
      const seq = yield* lastSeq(threadId).pipe(Effect.result);
      if (seq._tag === "Failure") return yield* retry(stop, seq.failure, "reading the thread");
      if (!store.markSending(stop, seq.success, now())) return true;
      const stopped = yield* Effect.tryPromise(() => sdk.threads.stop({ threadId })).pipe(
        Effect.result,
      );
      if (stopped._tag === "Failure")
        return yield* retry(stop, stopped.failure, "stopping the thread");
      const what = stopped.success.status === "stopping" ? "stopping" : "running";
      store.doneWithReply(stop, "stopped", stopReply(stop.activityId, what, stop.dropped), now());
      yield* Effect.logInfo(
        `Linear session ${session.sessionId}: stopped thread ${threadId} (${stopped.success.status}); ${stop.dropped} follow-up(s) dropped`,
      );
      return true;
    });

  /**
   * The follow-up a stop overtook mid-send (`sending`, written before it):
   * one bb took counts as sent, one it did not is dropped with the rest.
   * Returns the stop with its count.
   */
  const settleOvertaken = (threadId: string, stop: PromptRow) =>
    Effect.gen(function* () {
      const prompt = store.nextPrompt(stop.sessionId, "message");
      if (prompt?.status !== "sending" || prompt.linearAt > stop.linearAt) return stop;
      if (inFlight.has(prompt.activityId)) return stop;
      const sent = yield* alreadySent(threadId, prompt);
      store.patchPrompt(
        prompt.activityId,
        sent
          ? { status: "done", outcome: "sent", dueAt: null, sentAt: now() }
          : { status: "done", outcome: "dropped", dueAt: null, ackDueAt: null },
        now(),
      );
      if (sent) return stop;
      store.patchPrompt(stop.activityId, { dropped: stop.dropped + 1 }, now());
      return { ...stop, dropped: stop.dropped + 1 };
    });

  const handleStop = (session: SessionRow, stop: PromptRow) =>
    Effect.gen(function* () {
      const before = (id: string, dropped: number) => stopReply(id, "before-start", dropped);
      if (
        session.state === "new" &&
        store.stopBeforeStart(session.sessionId, "new", before, now())
      ) {
        return;
      }
      const fresh = store.session(session.sessionId) ?? session;
      if (fresh.state === "starting" || fresh.state === "new") {
        // The spawn is in flight: the start lane cancels it, or the stop
        // follows the thread as soon as it exists (`wakeInbox`).
        store.patchPrompt(stop.activityId, { dueAt: null }, now());
        return;
      }
      if (fresh.state === "running" && fresh.threadId !== null && !fresh.threadGone) {
        const settled = yield* settleOvertaken(fresh.threadId, stop).pipe(Effect.result);
        if (settled._tag === "Failure") {
          yield* retry(stop, settled.failure, "checking a follow-up before the stop");
          return;
        }
        const unqueued = yield* dropQueued(fresh.threadId, settled.success).pipe(Effect.result);
        if (unqueued._tag === "Failure") {
          yield* retry(stop, unqueued.failure, "clearing bb's queue before the stop");
          return;
        }
        yield* stopRunning({ ...fresh, threadId: fresh.threadId }, unqueued.success);
        return;
      }
      // No thread started (the spawn failed or came too late), or it is gone.
      const what =
        fresh.state === "failed" || fresh.state === "expired" ? "before-start" : "nothing";
      store.doneWithReply(stop, what, stopReply(stop.activityId, what, stop.dropped), now());
    });

  /** Passes a follow-up on, once. Returns whether the prompt is settled. */
  const send = (session: SessionRow & { threadId: string }, prompt: PromptRow) =>
    Effect.gen(function* () {
      const { threadId } = session;
      const done = (outcome: string) => {
        store.patchPrompt(
          prompt.activityId,
          { status: "done", outcome, dueAt: null, sentAt: now() },
          now(),
        );
        return true;
      };
      // bb took it. One a stop overtook while bb took it is stopped too, and
      // stays `sending` until it is, so a retry or a restart stops it again.
      const landed = (delivery: string) =>
        Effect.gen(function* () {
          const stop = store.newestStop(session.sessionId);
          if (stop === null || stop.linearAt < prompt.linearAt) return done(delivery);
          const stopped = yield* dropQueued(threadId, stop).pipe(
            Effect.andThen(Effect.tryPromise(() => sdk.threads.stop({ threadId }))),
            Effect.result,
          );
          if (stopped._tag === "Failure")
            return yield* retry(
              { ...prompt, status: "sending" },
              stopped.failure,
              "stopping what a follow-up started after a stop",
            );
          return done("stopped");
        });
      if (prompt.status === "sending") {
        const found = yield* alreadySent(threadId, prompt).pipe(Effect.result);
        if (found._tag === "Failure")
          return yield* retry(prompt, found.failure, "checking an earlier send");
        if (found.success) return yield* landed("sent");
      }
      // Written before the newest stop: never sent (a stop came while it was in flight).
      if (prompt.linearAt <= (store.newestStopAt(session.sessionId) ?? Number.NEGATIVE_INFINITY)) {
        store.patchPrompt(
          prompt.activityId,
          { status: "done", outcome: "dropped", dueAt: null, ackDueAt: null },
          now(),
        );
        return true;
      }
      if (session.stopAt !== null) {
        // The stopped turn ends first, so nothing of it is read after the silence ends.
        const thread = yield* Effect.tryPromise(() => sdk.threads.get({ threadId })).pipe(
          Effect.result,
        );
        if (thread._tag === "Failure")
          return yield* retry(prompt, thread.failure, "reading the thread");
        if (thread.success.status === "active") {
          return yield* retry(prompt, "its stopped turn has not ended yet", "waiting");
        }
      }
      const seq = yield* lastSeq(threadId).pipe(Effect.result);
      if (seq._tag === "Failure") return yield* retry(prompt, seq.failure, "reading the thread");
      // A stop that came during the reads above dropped it.
      if (!store.markSending(prompt, seq.success, now())) return true;
      inFlight.add(prompt.activityId);
      const sent = yield* Effect.tryPromise(() =>
        sdk.threads.send({
          threadId,
          mode: "steer-if-active",
          input: [{ type: "text", text: followUpText(redactedPrompt(prompt)), mentions: [] }],
        }),
      ).pipe(Effect.result, Effect.ensuring(Effect.sync(() => inFlight.delete(prompt.activityId))));
      if (sent._tag === "Failure") {
        // Still `sending`: the next attempt looks for the marker first.
        return yield* retry(
          { ...prompt, status: "sending" },
          sent.failure,
          "passing the follow-up on",
        );
      }
      yield* Effect.logInfo(
        `Linear session ${session.sessionId}: follow-up ${prompt.activityId} ${sent.success.delivery}`,
      );
      return yield* landed(sent.success.delivery);
    });

  /** Acts on one follow-up. Returns whether later ones may go (order is kept). */
  const handleMessage = (session: SessionRow, prompt: PromptRow) =>
    Effect.gen(function* () {
      if (session.state === "stopped") {
        // Stopped before its thread started: a new message starts it.
        store.restartStopped(session.sessionId, prompt.linearAt, now());
      }
      if (["new", "starting", "stopped"].includes(session.state)) {
        // Waits for the thread; `wakeInbox` brings it back once it runs or the session ends.
        store.patchPrompt(prompt.activityId, { dueAt: null }, now());
        return false;
      }
      if (session.state !== "running" || session.threadId === null || session.threadGone) {
        store.patchPrompt(prompt.activityId, { ackDueAt: null }, now());
        const state = session.threadGone ? "ended" : session.state;
        store.doneWithReply(
          prompt,
          "undeliverable",
          undeliverable(prompt.activityId, state),
          now(),
        );
        return true;
      }
      return yield* send({ ...session, threadId: session.threadId }, prompt);
    });

  const due = (at: number | null) => at !== null && at <= now();

  /** The stop lane's step: the oldest due stop. Then the follow-ups behind it may go. */
  const stopStep = (row: SessionRow) =>
    Effect.gen(function* () {
      const stop = store.nextPrompt(row.sessionId, "stop");
      const session = store.session(row.sessionId);
      if (stop === null || session === null || !due(stop.dueAt)) return;
      yield* handleStop(session, stop);
      if (store.nextPrompt(row.sessionId, "stop") === null) store.wakeSends(row.sessionId, now());
    }).pipe(
      Effect.catchDefect((defect) =>
        Effect.logError(`Linear session ${row.sessionId} (stop) crashed: ${errorText(defect)}`),
      ),
      Effect.ensuring(Effect.sync(() => store.finishStops(row.sessionId))),
    );

  /** The inbox lane's step: up to MAX_SENDS due follow-ups, none while a stop waits. */
  const step = (row: SessionRow) =>
    Effect.gen(function* () {
      for (let sent = 0; sent < MAX_SENDS; sent += 1) {
        // Read fresh each time: a stop ingested during a send goes first.
        if (store.nextPrompt(row.sessionId, "stop") !== null) return;
        const prompt = store.nextPrompt(row.sessionId, "message");
        const session = store.session(row.sessionId);
        if (prompt === null || session === null || !due(prompt.dueAt)) return;
        if (!(yield* handleMessage(session, prompt))) return;
      }
    }).pipe(
      Effect.catchDefect((defect) =>
        Effect.logError(`Linear session ${row.sessionId} (inbox) crashed: ${errorText(defect)}`),
      ),
      Effect.ensuring(Effect.sync(() => store.finishInbox(row.sessionId))),
    );

  /** Posts one follow-up's acknowledging thought, once, or drops it when something else answered. */
  const acknowledge = (session: SessionRow, prompt: PromptRow) =>
    Effect.gen(function* () {
      // Its own turn already answered: a thought after that reply would reopen the session.
      const answered =
        prompt.sentAt !== null &&
        (session.lastActivityAt ?? 0) > prompt.sentAt &&
        ["response", "error"].includes(session.lastActivityType ?? "");
      const replaced =
        prompt.status === "done" && !["sent", "queued"].includes(prompt.outcome ?? "");
      if (answered || replaced || now() - prompt.linearAt > STALE_HORIZON_MS) {
        store.patchPrompt(prompt.activityId, { ackDueAt: null }, now());
        return;
      }
      const waiting = session.state === "new" || session.state === "starting";
      const posted = yield* postActivity(session.organizationId, {
        sessionId: session.sessionId,
        key: `prompt:${prompt.activityId}`,
        ephemeral: true,
        content: { type: "thought", body: waiting ? ackBody.waiting : ackBody.sent },
      }).pipe(
        Effect.mapError((error) => fromLinear(error, "acknowledging a follow-up")),
        Effect.result,
      );
      if (posted._tag === "Success") {
        store.patchPrompt(prompt.activityId, { ackDueAt: null }, now());
        store.recordActivity(session.sessionId, "thought", now());
        return;
      }
      const error = posted.failure;
      const wait =
        error.retryAfterMs ?? backoffMs(prompt.ackAttempts, ACK_RETRY.base, ACK_RETRY.max);
      store.patchPrompt(
        prompt.activityId,
        { ackAttempts: prompt.ackAttempts + 1, ackDueAt: now() + wait },
        now(),
      );
      if (prompt.ackAttempts === 0) {
        yield* Effect.logWarning(`Linear prompt ${prompt.activityId}: ${error.message}; retrying`);
      }
    });

  /** The acknowledgement lane's step. */
  const acknowledgements = (row: SessionRow) =>
    Effect.gen(function* () {
      for (const prompt of store.dueAcks(row.sessionId, now())) {
        const session = store.session(row.sessionId);
        if (session !== null)
          yield* acknowledge(session, store.prompt(prompt.activityId) ?? prompt);
      }
    }).pipe(Effect.ensuring(Effect.sync(() => store.finishPromptAcks(row.sessionId))));

  return { step, stopStep, acknowledgements };
}
