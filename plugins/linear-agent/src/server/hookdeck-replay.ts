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
}

class ApiFailure extends Error {}

/**
 * Moves the cursor to a handled request's ingest time. The newest minute stays
 * behind it: Hookdeck may not have counted a just-ingested request's ignored
 * events yet.
 */
function advanceCursor(deps: ReplayDeps, at: string | null): void {
  if (at !== null && Date.parse(at) < deps.now() - 60_000) deps.store.setMeta(CURSOR_KEY, at);
}

/**
 * One sweep. Requests are visited oldest first and the cursor advances past
 * each one handled, so a failed sweep resumes where it stopped and a request
 * is retried at most once (`hookdeck_replays`).
 */
export async function replayMissed(
  deps: ReplayDeps,
  target: ReplayTarget,
  signal: AbortSignal,
): Promise<ReplayResult> {
  const call = async <S extends Schema.Top & { readonly DecodingServices: never }>(
    method: "GET" | "POST",
    path: string,
    schema: S | null,
    body?: unknown,
  ): Promise<S["Type"] | null> => {
    let response: Response;
    let text: string;
    try {
      response = await deps.fetch(`${HOOKDECK_API_URL}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${target.apiKey}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      text = await response.text();
    } catch (error) {
      throw new ApiFailure(`Hookdeck API unreachable: ${(error as Error).message}`);
    }
    if (!response.ok) {
      throw new ApiFailure(
        `Hookdeck ${method} ${path.split("?")[0]} failed (HTTP ${response.status})`,
      );
    }
    if (schema === null) return null;
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(schema))(text);
    if (Option.isNone(decoded)) {
      throw new ApiFailure(`Hookdeck ${method} ${path.split("?")[0]} answered unexpectedly`);
    }
    return decoded.value;
  };

  const { store } = deps;
  const floor = deps.now() - deps.horizonMs;
  const saved = Date.parse(store.meta(CURSOR_KEY) ?? "");
  const since = new Date(Number.isFinite(saved) ? Math.max(saved, floor) : floor).toISOString();
  let checked = 0;
  let retried = 0;

  /** Retries one request if Hookdeck dropped it for the plugin's connection. */
  const visit = async (request: typeof RequestModel.Type) => {
    if (store.replayChecked(request.id) || (request.ignored_count ?? 1) === 0) return;
    checked += 1;
    const id = encodeURIComponent(request.id);
    const ignored = await call("GET", `/requests/${id}/ignored_events?limit=250`, IgnoredPage);
    const missed = (ignored?.models ?? []).some(
      (event) => event.cause === "CLI_DISCONNECTED" && event.webhook_id === target.connectionId,
    );
    if (missed) {
      await call("POST", `/requests/${id}/retry`, null, { webhook_ids: [target.connectionId] });
      retried += 1;
    }
    store.recordReplay(request.id, missed ? "retried" : "nothing-to-retry", deps.now());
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
        advanceCursor(deps, request.ingested_at ?? request.created_at ?? null);
      }
      next = listed?.pagination?.next ?? null;
      more = next !== null && (listed?.models.length ?? 0) >= PAGE;
      if (!more) break;
    }
    return { checked, retried, error: null, more };
  } catch (error) {
    if (error instanceof ApiFailure) {
      return { checked, retried, error: error.message, more: false };
    }
    throw error;
  }
}
