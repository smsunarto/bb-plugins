/**
 * Recovers deliveries Hookdeck dropped while no `hookdeck listen` was
 * connected. With no CLI attached, Hookdeck stores each request but creates
 * no event for the CLI connection: it records an ignored event with the cause
 * `CLI_DISCONNECTED`, and nothing is delivered on reconnect
 * (https://hookdeck.com/docs/cli/listen#events-received-while-you-are-not-listening).
 * So each time the tunnel connects, the plugin lists the Source's requests
 * since its last sweep and retries the ones whose ignored event on the
 * plugin's own connection is CLI_DISCONNECTED. The retry creates the event, the
 * CLI forwards it, and the listener's dedupe drops anything already logged.
 *
 * API (https://api.hookdeck.com/2026-09-01/openapi): GET /requests filtered by
 * `source_id` and `ingested_at[gte]`, GET /requests/{id}/ignored_events, and
 * POST /requests/{id}/retry with `webhook_ids` limited to the plugin's
 * connection, so other connections on the Source are never re-run.
 */
import { Option, Schema } from "effect";
import { HOOKDECK_API_URL } from "./settings.ts";
import type { ReplayRecord } from "./session-store.ts";
import type { Store } from "./store.ts";

const TIMEOUT_MS = 15_000;
/** Requests listed per page, and pages per sweep: at most 1,000 requests a sweep. */
const PAGE = 100;
const MAX_PAGES = 10;
const CURSOR_KEY = "hookdeck.replayCursor";

const RequestModel = Schema.Struct({
  id: Schema.String,
  ingested_at: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.String),
  ignored_count: Schema.optional(Schema.NullOr(Schema.Number)),
});
const RequestPage = Schema.Struct({
  models: Schema.Array(RequestModel),
  pagination: Schema.optional(
    Schema.Struct({ next: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
});
const IgnoredPage = Schema.Struct({
  models: Schema.Array(Schema.Struct({ webhook_id: Schema.String, cause: Schema.String })),
});
/** POST /requests/{id}/retry: the events it created, which may be none. */
const RetryResult = Schema.Struct({
  events: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.Struct({ webhook_id: Schema.optional(Schema.String) }))),
  ),
});
/**
 * Hookdeck may not have counted a just-ingested request's ignored events yet:
 * a request younger than this is looked at again before it is settled.
 */
const SETTLE_MS = 60_000;
/** A retry Hookdeck answered without an event for our connection is tried this often per connection. */
const MAX_UNCONFIRMED = 3;
/** When an unconfirmed retry is tried again while the tunnel stays connected. */
const UNCONFIRMED_REVISIT_MS = 60_000;
/** Recorded requests looked at again per sweep. */
const MAX_REVISITS = 100;

export interface ReplayDeps {
  fetch: typeof globalThis.fetch;
  store: Store;
  now: () => number;
  /** How far back a first sweep looks: the listener's freshness window. */
  horizonMs: number;
}

export interface ReplayTarget {
  apiKey: string;
  sourceId: string;
  connectionId: string;
  /** When the tunnel's current connection began: requests left unconfirmed before it are tried again. */
  connectedAt: number;
}

export interface ReplayResult {
  checked: number;
  retried: number;
  error: string | null;
  /** The sweep stopped at its page cap with requests left; run another. */
  more: boolean;
  /** Some requests were not settled; sweep again at this time while connected. */
  revisitAt: number | null;
  /** Requests Hookdeck never confirmed a redelivery of; tried again on the next connection. */
  gaveUp: number;
}

/** A Hookdeck API call failed; `status` is the HTTP status when Hookdeck answered one. */
class ApiFailure extends Error {
  readonly status: number | null;

  constructor(message: string, status: number | null = null) {
    super(message);
    this.status = status;
  }
}

/**
 * Whether a failure belongs to one request (Hookdeck answered that request
 * with an error) rather than to the whole sweep (unreachable, the key
 * refused, rate limited), which stops the sweep and is retried with it.
 */
const perRequest = (error: ApiFailure) =>
  error.status !== null && ![401, 403, 429].includes(error.status);

/** A Hookdeck API call with the key; any failure is an ApiFailure. `schema` null skips the body. */
function hookdeckClient(fetch: typeof globalThis.fetch, apiKey: string, signal: AbortSignal) {
  return async <S extends Schema.Top & { readonly DecodingServices: never }>(
    method: "GET" | "POST",
    path: string,
    schema: S | null,
    body?: unknown,
  ): Promise<S["Type"] | null> => {
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${HOOKDECK_API_URL}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${apiKey}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      text = await response.text();
    } catch (error) {
      throw new ApiFailure(`Hookdeck API unreachable: ${(error as Error).message}`);
    }
    const what = `Hookdeck ${method} ${path.split("?")[0]}`;
    if (!response.ok) {
      throw new ApiFailure(`${what} failed (HTTP ${response.status})`, response.status);
    }
    if (schema === null) return null;
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(schema))(text);
    if (Option.isNone(decoded)) throw new ApiFailure(`${what} answered unexpectedly`);
    return decoded.value;
  };
}

/** When a request entered Hookdeck. */
const ingestedAt = (request: typeof RequestModel.Type) =>
  request.ingested_at ?? request.created_at ?? null;

/**
 * One sweep. Listed requests are visited oldest first, and the cursor moves
 * past every one of them, so a request that must be looked at again never
 * holds the sweep back: its record (`hookdeck_replays`) brings it back.
 *
 * - `pending`: too young to settle (Hookdeck may not have counted its
 *   ignored events yet); looked at again once SETTLE_MS have passed.
 * - `unconfirmed`: Hookdeck answered the retry without an event for our
 *   connection; tried again after UNCONFIRMED_REVISIT_MS, and on a new
 *   connection, up to MAX_UNCONFIRMED times a connection.
 * - `gave-up`: unconfirmed that often; shown in status and tried again
 *   when the tunnel next connects.
 * - `retried`, `nothing-to-retry` and `expired` (Hookdeck no longer holds
 *   the request) are final.
 *
 * A request Hookdeck refuses (a 4xx for that request) counts as an
 * unconfirmed retry of it alone; one it fails (a 5xx) is looked at again
 * after UNCONFIRMED_REVISIT_MS without counting. Either way the sweep goes
 * on to the next.
 */
export async function replayMissed(
  deps: ReplayDeps,
  target: ReplayTarget,
  signal: AbortSignal,
): Promise<ReplayResult> {
  const call = hookdeckClient(deps.fetch, target.apiKey, signal);
  const { store } = deps;
  const since = sweepFrom(deps);
  let checked = 0;
  let retried = 0;

  /** Retries one request if Hookdeck dropped it for the plugin's connection. */
  const visit = async (requestId: string, ingested: number) => {
    const record = store.replayRecord(requestId);
    const settled = !(ingested > deps.now() - SETTLE_MS);
    checked += 1;
    const id = encodeURIComponent(requestId);
    const ignored = await call("GET", `/requests/${id}/ignored_events?limit=250`, IgnoredPage);
    const missed = (ignored?.models ?? []).some(
      (event) => event.cause === "CLI_DISCONNECTED" && event.webhook_id === target.connectionId,
    );
    if (!missed) {
      if (settled) store.recordReplay(requestId, "nothing-to-retry", 0, null, deps.now());
      else store.recordReplay(requestId, "pending", 0, ingested + SETTLE_MS, deps.now());
      return;
    }
    const answer = await call("POST", `/requests/${id}/retry`, RetryResult, {
      webhook_ids: [target.connectionId],
    });
    // Only an event for our connection means Hookdeck will deliver it again.
    const confirmed = (answer?.events ?? []).some(
      (event) => event.webhook_id === target.connectionId,
    );
    if (confirmed) {
      retried += 1;
      store.recordReplay(
        requestId,
        "retried",
        attemptsAfter(record, target.connectedAt),
        null,
        deps.now(),
      );
    } else unconfirmed(requestId, record);
  };

  const unconfirmed = (requestId: string, record: ReplayRecord | null) => {
    const attempts = attemptsAfter(record, target.connectedAt);
    if (attempts >= MAX_UNCONFIRMED) {
      store.recordReplay(requestId, "gave-up", attempts, null, deps.now());
    } else {
      const next = deps.now() + UNCONFIRMED_REVISIT_MS;
      store.recordReplay(requestId, "unconfirmed", attempts, next, deps.now());
    }
  };

  /** `visit`, with a failure Hookdeck answered for this request recorded on it alone. */
  const visitOne = async (requestId: string, ingested: number) => {
    try {
      await visit(requestId, ingested);
    } catch (error) {
      if (!(error instanceof ApiFailure) || !perRequest(error)) throw error;
      const record = store.replayRecord(requestId);
      if (error.status === 404 || error.status === 410) {
        store.recordReplay(requestId, "expired", 0, null, deps.now());
      } else if ((error.status ?? 0) >= 500) {
        const attempts = attemptsAfter(record, target.connectedAt) - 1;
        const next = deps.now() + UNCONFIRMED_REVISIT_MS;
        store.recordReplay(requestId, "unconfirmed", attempts, next, deps.now());
      } else unconfirmed(requestId, record);
    }
  };

  /** A listed request: visited when new and ignored, recorded when too young to settle. */
  const listed = async (request: typeof RequestModel.Type) => {
    if (store.replayRecord(request.id) !== null) return;
    const ingested = Date.parse(ingestedAt(request) ?? "");
    if ((request.ignored_count ?? 1) > 0) await visitOne(request.id, ingested);
    else if (ingested > deps.now() - SETTLE_MS) {
      store.recordReplay(request.id, "pending", 0, ingested + SETTLE_MS, deps.now());
    }
  };

  /** Visits the Source's requests since the last sweep; returns whether pages are left. */
  const listSince = async () => {
    let next: string | null = null;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query: URLSearchParams = new URLSearchParams({
        source_id: target.sourceId,
        "ingested_at[gte]": since,
        order_by: "ingested_at",
        dir: "asc",
        limit: String(PAGE),
        ...(next ? { next } : {}),
      });
      const found: typeof RequestPage.Type | null = await call(
        "GET",
        `/requests?${query}`,
        RequestPage,
      );
      for (const request of found?.models ?? []) {
        await listed(request);
        const at = ingestedAt(request);
        if (at !== null) store.setMeta(CURSOR_KEY, at);
      }
      next = found?.pagination?.next ?? null;
      if (next === null || (found?.models.length ?? 0) < PAGE) return false;
    }
    return true;
  };

  try {
    const pagesLeft = await listSince();
    // Recorded requests whose time came, or that a new connection may now
    // deliver. Each visit takes its request out of this set, so one more than
    // the cap tells whether another sweep has work.
    const due = store.dueReplays(deps.now(), target.connectedAt, MAX_REVISITS + 1);
    for (const id of due.slice(0, MAX_REVISITS)) await visitOne(id, 0);
    const more = pagesLeft || due.length > MAX_REVISITS;
    return { checked, retried, error: null, more, ...pending(store) };
  } catch (error) {
    if (error instanceof ApiFailure) {
      return { checked, retried, error: error.message, more: false, ...pending(store) };
    }
    throw error;
  }
}

/** Where a sweep starts: after the last request settled, at most the horizon back. */
const sweepFrom = (deps: ReplayDeps) => {
  const floor = deps.now() - deps.horizonMs;
  const saved = Date.parse(deps.store.meta(CURSOR_KEY) ?? "");
  return new Date(Number.isFinite(saved) ? Math.max(saved, floor) : floor).toISOString();
};

/** Unconfirmed attempts count within one connection; a new connection starts them over. */
const attemptsAfter = (record: ReplayRecord | null, connectedAt: number) =>
  (record?.outcome === "unconfirmed" && record.checkedAt >= connectedAt ? record.attempts : 0) + 1;

/** What is left for later: when the next unsettled request is due, and how many were given up. */
const pending = (store: Store) => ({
  revisitAt: store.nextReplayAt(),
  gaveUp: store.replayCount("gave-up"),
});
