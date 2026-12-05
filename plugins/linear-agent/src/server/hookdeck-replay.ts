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
/** A retry Hookdeck answered without an event for our connection is tried this often. */
const MAX_UNCONFIRMED = 3;
/** When an unconfirmed retry is tried again while the tunnel stays connected. */
const UNCONFIRMED_REVISIT_MS = 60_000;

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
}

export interface ReplayResult {
  checked: number;
  retried: number;
  error: string | null;
  /** The sweep stopped at its page cap with requests left; run another. */
  more: boolean;
  /** Some requests were not settled; sweep again at this time while connected. */
  revisitAt: number | null;
}

class ApiFailure extends Error {}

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
    if (!response.ok) throw new ApiFailure(`${what} failed (HTTP ${response.status})`);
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
 * One sweep. Requests are visited oldest first and the cursor advances past
 * each one settled, so a failed sweep resumes where it stopped.
 *
 * - A retry counts only when Hookdeck's answer holds an event for our
 *   connection; otherwise it is `unconfirmed` and tried again, at most
 *   MAX_UNCONFIRMED times (`hookdeck_replays`).
 * - A request younger than SETTLE_MS is not settled: it is looked at again
 *   at `revisitAt`, and the cursor stays before it.
 */
export async function replayMissed(
  deps: ReplayDeps,
  target: ReplayTarget,
  signal: AbortSignal,
): Promise<ReplayResult> {
  const call = hookdeckClient(deps.fetch, target.apiKey, signal);
  const { store } = deps;
  const floor = deps.now() - deps.horizonMs;
  const saved = Date.parse(store.meta(CURSOR_KEY) ?? "");
  const since = new Date(Number.isFinite(saved) ? Math.max(saved, floor) : floor).toISOString();
  let checked = 0;
  let retried = 0;
  let revisitAt: number | null = null;
  // The cursor stops at the first request that must be looked at again, so the
  // next sweep lists it; settled requests behind it are skipped by their record.
  let frozen = false;
  const revisit = (at: number) => {
    revisitAt = revisitAt === null ? at : Math.min(revisitAt, at);
    frozen = true;
  };

  /** Retries one request if Hookdeck dropped it for the plugin's connection. */
  const visit = async (request: typeof RequestModel.Type) => {
    const record = store.replayRecord(request.id);
    if (record !== null && record.outcome !== "unconfirmed") return;
    const ingested = Date.parse(ingestedAt(request) ?? "");
    const settled = !(ingested > deps.now() - SETTLE_MS);
    if ((request.ignored_count ?? 1) === 0) {
      if (!settled) revisit(ingested + SETTLE_MS);
      return;
    }
    checked += 1;
    const id = encodeURIComponent(request.id);
    const ignored = await call("GET", `/requests/${id}/ignored_events?limit=250`, IgnoredPage);
    const missed = (ignored?.models ?? []).some(
      (event) => event.cause === "CLI_DISCONNECTED" && event.webhook_id === target.connectionId,
    );
    if (!missed) {
      if (settled) store.recordReplay(request.id, "nothing-to-retry", deps.now());
      else revisit(ingested + SETTLE_MS);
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
      store.recordReplay(request.id, "retried", deps.now());
    } else if ((record?.attempts ?? 0) + 1 >= MAX_UNCONFIRMED) {
      store.recordReplay(request.id, "gave-up", deps.now());
    } else {
      store.recordReplay(request.id, "unconfirmed", deps.now());
      revisit(deps.now() + UNCONFIRMED_REVISIT_MS);
    }
  };

  const advanceCursor = (at: string | null) => {
    if (!frozen && at !== null) store.setMeta(CURSOR_KEY, at);
  };

  try {
    let next: string | null = null;
    let more = false;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const query: URLSearchParams = new URLSearchParams({
        source_id: target.sourceId,
        "ingested_at[gte]": since,
        order_by: "ingested_at",
        dir: "asc",
        limit: String(PAGE),
        ...(next ? { next } : {}),
      });
      const listed: typeof RequestPage.Type | null = await call(
        "GET",
        `/requests?${query}`,
        RequestPage,
      );
      for (const request of listed?.models ?? []) {
        await visit(request);
        advanceCursor(ingestedAt(request));
      }
      next = listed?.pagination?.next ?? null;
      more = next !== null && (listed?.models.length ?? 0) >= PAGE;
      if (!more) break;
    }
    return { checked, retried, error: null, more, revisitAt };
  } catch (error) {
    if (error instanceof ApiFailure) {
      return { checked, retried, error: error.message, more: false, revisitAt };
    }
    throw error;
  }
}
