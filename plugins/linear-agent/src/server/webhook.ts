/**
 * Linear webhook ingress: a listener the plugin owns on its own loopback port.
 * `hookdeck listen` (see hookdeck.ts) forwards Linear's deliveries to it from a
 * Hookdeck Source, so bb itself is never public. It answers POST on
 * WEBHOOK_PATH only, verifies Linear's HMAC over the raw body, drops
 * redeliveries, rejects stale timestamps, and appends each accepted delivery
 * to the event log before it answers 200.
 *
 * GET on WEBHOOK_PATH is Linear's OAuth redirect, which the OAuth Source
 * forwards (see hookdeck-api.ts); `oauthCallback` handles it. Anyone who can
 * reach a Hookdeck Source can send one, so the single-use `state` is its only
 * authentication, and its answer goes to Hookdeck, never to the browser.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Effect, Option, Schema, Stream, SubscriptionRef } from "effect";
import { WEBHOOK_PATH } from "./settings.ts";
import type { NewEvent, Store } from "./store.ts";

/**
 * How old a signed delivery may be when it arrives. Linear suggests 60 s, but
 * a delivery reaches bb through Hookdeck, which holds it while the CLI is away
 * and lets it be retried or replayed for as long as it keeps the request: 3
 * days on Hookdeck's free plan, 7 on Team (hookdeck.com/pricing). Seven days
 * covers both. Replays inside the window are still refused: the signature
 * proves Linear sent the body, and the event log, which is never pruned,
 * answers a second copy of a delivery id or body as a duplicate. Sessions this
 * late are not worked on (see STALE_HORIZON_MS in sessions.ts).
 */
export const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
/** A signed time this far ahead of bb's clock is refused: clocks drift, but not by more. */
export const MAX_FUTURE_MS = 5 * 60_000;
/** Linear's agent payloads are a few KiB; anything near this is not Linear. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** A slow client gets cut off well inside Linear's own 5 s deadline. */
const REQUEST_TIMEOUT_MS = 4_000;
/** The Hookdeck CLI opens at most 50 by default; more than this is not it. */
const MAX_CONNECTIONS = 64;

/** The signed envelope every Linear webhook body has. The rest is stored as sent. */
const Envelope = Schema.Struct({
  type: Schema.String,
  action: Schema.optional(Schema.NullOr(Schema.String)),
  organizationId: Schema.optional(Schema.NullOr(Schema.String)),
  webhookTimestamp: Schema.Number,
  agentSession: Schema.optional(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
});
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope));

export type Delivery =
  | { outcome: "rejected"; status: 400 | 401 | 503; reason: string }
  | { outcome: "accepted" | "duplicate"; event: NewEvent };

export interface DeliveryInput {
  body: Buffer;
  /** `Linear-Signature`, which Hookdeck forwards unchanged. */
  signature: string | undefined;
  /** `Linear-Delivery`; Hookdeck retries and replays keep it. */
  deliveryId: string | undefined;
  /** `X-Hookdeck-EventID` and `X-Hookdeck-Attempt-Count`: unsigned, tracing only. */
  hookdeckEventId: string | undefined;
  hookdeckAttempt: string | undefined;
  secret: string | undefined;
  now: number;
}

/**
 * Checks that a delivery is Linear's and parses it. Pure: freshness and
 * dedupe need the log, so `ingest` does those. `secret` empty means
 * unconfigured, never "accept anything".
 */
export function verifyDelivery(input: DeliveryInput): Exclude<Delivery, { outcome: "duplicate" }> {
  if (!input.secret) return { outcome: "rejected", status: 503, reason: "webhook secret not set" };
  const expected = createHmac("sha256", input.secret).update(input.body).digest();
  const presented = Buffer.from(input.signature ?? "", "hex");
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) {
    return { outcome: "rejected", status: 401, reason: "bad signature" };
  }
  const envelope = decodeEnvelope(input.body.toString("utf8"));
  if (Option.isNone(envelope)) {
    return { outcome: "rejected", status: 400, reason: "not a Linear webhook body" };
  }
  if (!input.deliveryId) {
    return { outcome: "rejected", status: 400, reason: "missing Linear-Delivery header" };
  }
  const { type, action, organizationId, webhookTimestamp, agentSession } = envelope.value;
  const attempt = Number(input.hookdeckAttempt);
  return {
    outcome: "accepted",
    event: {
      deliveryId: input.deliveryId,
      bodySha256: createHash("sha256").update(input.body).digest("hex"),
      type,
      action: action ?? null,
      organizationId: organizationId ?? null,
      agentSessionId: agentSession?.id ?? null,
      webhookTimestamp,
      receivedAt: input.now,
      payload: input.body.toString("utf8"),
      hookdeckEventId: input.hookdeckEventId?.slice(0, 128) || null,
      hookdeckAttempt: Number.isSafeInteger(attempt) && attempt > 0 ? attempt : null,
    },
  };
}

/**
 * Verifies a delivery and appends it to the log. Returns once the row is
 * durable, so the 200 that follows never acknowledges a lost event.
 *
 * Order matters: a redelivery of an event already logged answers 200 before
 * the freshness check, so a Hookdeck retry that lands after the window stops
 * instead of failing on every attempt.
 */
export function ingest(store: Store, input: DeliveryInput): Delivery {
  const verdict = verifyDelivery(input);
  if (verdict.outcome !== "accepted") return verdict;
  const { event } = verdict;
  if (store.hasEvent(event.deliveryId, event.bodySha256)) return { outcome: "duplicate", event };
  // Freshness comes from the signed body, not the unsigned Linear-Timestamp header.
  const age = input.now - event.webhookTimestamp;
  if (age > MAX_AGE_MS || age < -MAX_FUTURE_MS) {
    return { outcome: "rejected", status: 401, reason: "stale timestamp" };
  }
  return store.appendEvent(event) ? verdict : { outcome: "duplicate", event };
}

/** What `status` shows about the listener. */
export type ListenerState =
  | { state: "stopped" }
  | { state: "listening"; port: number }
  | { state: "failed"; port: number; error: string };

export interface ListenerDeps {
  store: Store;
  now: () => number;
  /** Read on every delivery, so it must be cheap and current. */
  webhookSecret: () => string | undefined;
  log: (line: string) => void;
  /** Called after an event is logged, to wake the session worker. Must not block. */
  appended?: (event: NewEvent) => void;
  /** Handles Linear's OAuth redirect from its query; absent, GET is refused. */
  oauthCallback?: (query: URLSearchParams) => Promise<{ status: number; body: string }>;
}

function send(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(body);
}

function readBody(request: IncomingMessage): Promise<Buffer | "too-large"> {
  return new Promise((resolve, reject) => {
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return resolve("too-large");
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        request.removeAllListeners("data");
        request.resume();
        resolve("too-large");
      } else chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

/** Anyone on the internet can trigger a rejection, so each reason logs at most once a minute. */
const REJECTION_LOG_INTERVAL_MS = 60_000;

function rejectionLogger(deps: ListenerDeps) {
  const last = new Map<string, { at: number; suppressed: number }>();
  return (reason: string) => {
    const now = deps.now();
    const entry = last.get(reason);
    if (entry !== undefined && now - entry.at < REJECTION_LOG_INTERVAL_MS) {
      entry.suppressed += 1;
      return;
    }
    const more = entry?.suppressed ? ` (${entry.suppressed} more since the last report)` : "";
    last.set(reason, { at: now, suppressed: 0 });
    deps.log(`Rejected a webhook delivery: ${reason}${more}`);
  };
}

/** Answers Linear's OAuth redirect; a failure that escapes the callback answers 500. */
async function answerOAuth(
  callback: NonNullable<ListenerDeps["oauthCallback"]>,
  search: string,
  response: ServerResponse,
  log: (line: string) => void,
): Promise<void> {
  try {
    const answer = await callback(new URLSearchParams(search));
    send(response, answer.status, answer.body);
  } catch (error) {
    log(`OAuth callback failed: ${error instanceof Error ? error.message : String(error)}`);
    send(response, 500, "internal error");
  }
}

function handler(deps: ListenerDeps) {
  const logRejection = rejectionLogger(deps);
  return async (request: IncomingMessage, response: ServerResponse) => {
    const [path, search = ""] = (request.url ?? "").split(/\?(.*)/su);
    if (path !== WEBHOOK_PATH) return send(response, 404, "not found");
    if (request.method === "GET" && deps.oauthCallback !== undefined) {
      return answerOAuth(deps.oauthCallback, search, response, deps.log);
    }
    if (request.method !== "POST") {
      response.setHeader("allow", deps.oauthCallback === undefined ? "POST" : "GET, POST");
      return send(response, 405, "method not allowed");
    }
    try {
      const body = await readBody(request);
      if (body === "too-large") {
        response.setHeader("connection", "close");
        return send(response, 413, "payload too large");
      }
      const header = (name: string) => {
        const value = request.headers[name];
        return Array.isArray(value) ? value[0] : value;
      };
      const result = ingest(deps.store, {
        body,
        signature: header("linear-signature"),
        deliveryId: header("linear-delivery"),
        hookdeckEventId: header("x-hookdeck-eventid"),
        hookdeckAttempt: header("x-hookdeck-attempt-count"),
        secret: deps.webhookSecret(),
        now: deps.now(),
      });
      if (result.outcome === "rejected") {
        logRejection(result.reason);
        return send(response, result.status, result.reason);
      }
      if (result.outcome === "accepted") deps.appended?.(result.event);
      return send(response, 200, result.outcome === "duplicate" ? "duplicate" : "ok");
    } catch (error) {
      // A failed write answers 500 so Linear retries the delivery later.
      deps.log(
        `Webhook delivery failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!response.headersSent) send(response, 500, "internal error");
      return undefined;
    }
  };
}

/** Binds a listener on 127.0.0.1:`port` for the enclosing scope. */
const listen = (deps: ListenerDeps, port: number) =>
  Effect.acquireRelease(
    Effect.callback<Server, Error>((resume) => {
      const server = createServer(
        { requestTimeout: REQUEST_TIMEOUT_MS, headersTimeout: REQUEST_TIMEOUT_MS },
        handler(deps),
      );
      server.maxConnections = MAX_CONNECTIONS;
      server.keepAliveTimeout = 5_000;
      server.once("error", (error) => resume(Effect.fail(error)));
      server.listen(port, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeAllConnections();
      }),
  );

/** Waits between attempts to bind a busy port: 2, 4, 8 … seconds, at most a minute. */
const bindRetryMs = (failures: number) => Math.min(2_000 * 2 ** (failures - 1), 60_000);

/**
 * The listener service: serves on the port `port` holds, rebinding whenever it
 * changes, until interrupted. A port that cannot be bound is reported in
 * `state` and retried with backoff, or at once when the setting changes.
 */
export const runListener = (
  deps: ListenerDeps,
  port: SubscriptionRef.SubscriptionRef<number>,
  state: (next: ListenerState) => void,
) =>
  Effect.gen(function* () {
    let failures = 0;
    let previous: number | null = null;
    while (true) {
      const current = yield* SubscriptionRef.get(port);
      if (current !== previous) failures = 0;
      previous = current;
      const portChange = SubscriptionRef.changes(port).pipe(
        Stream.filter((next) => next !== current),
        Stream.runHead,
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const bound = yield* Effect.result(listen(deps, current));
          if (bound._tag === "Success") {
            failures = 0;
            state({ state: "listening", port: current });
            yield* Effect.logInfo(`Webhook listener on 127.0.0.1:${current}${WEBHOOK_PATH}`);
            yield* portChange;
            return;
          }
          failures += 1;
          state({ state: "failed", port: current, error: bound.failure.message });
          if (failures === 1) {
            yield* Effect.logError(
              `Webhook listener could not bind port ${current}: ${bound.failure.message}; retrying`,
            );
          }
          yield* Effect.raceFirst(portChange, Effect.sleep(bindRetryMs(failures)));
        }),
      );
    }
  }).pipe(Effect.ensuring(Effect.sync(() => state({ state: "stopped" }))));
