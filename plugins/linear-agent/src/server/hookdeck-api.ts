/**
 * The Hookdeck connection the tunnel listens on. Before each `hookdeck listen`
 * the plugin makes sure a connection it names runs from its Source to a CLI
 * destination at WEBHOOK_PATH. The CLI then listens on that connection alone,
 * with no `--path`, so it neither picks among other CLI destinations of the
 * Source nor rewrites any destination's path.
 *
 * It reads first and writes only to create what is missing: an existing
 * connection is checked, never changed, and an existing destination of that
 * name is reused only when it is already the right CLI destination. A
 * mismatch is reported instead of repaired, since repairing would retarget
 * resources the user may rely on.
 *
 * The OAuth Source (`ensureOAuthSource`) is a second Source, which accepts
 * GET only, with a connection of the same name to that same CLI destination,
 * so the one `hookdeck listen` forwards Linear's OAuth redirect too.
 *
 * API: https://hookdeck.com/docs/api (GET /sources, GET /connections,
 * GET /destinations, POST /connections).
 */
import { Option, Schema } from "effect";
import {
  DEFAULT_CONNECTION,
  HOOKDECK_API_URL,
  OAUTH_SOURCE_RESPONSE,
  WEBHOOK_PATH,
} from "./settings.ts";

const TIMEOUT_MS = 15_000;

const Source = Schema.Struct({
  id: Schema.String,
  url: Schema.String,
  /** Whether Hookdeck verifies a signature on each request; a browser redirect carries none. */
  authenticated: Schema.optional(Schema.NullOr(Schema.Boolean)),
  config: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        allowed_http_methods: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
      }),
    ),
  ),
});
const Destination = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  type: Schema.optional(Schema.NullOr(Schema.String)),
  config: Schema.optional(
    Schema.NullOr(Schema.Struct({ path: Schema.optional(Schema.NullOr(Schema.String)) })),
  ),
});
const Connection = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  source: Source,
  destination: Destination,
  /** Set while the connection is paused: Hookdeck holds its events. */
  paused_at: Schema.optional(Schema.NullOr(Schema.String)),
});
const list = <S extends Schema.Top>(model: S) => Schema.Struct({ models: Schema.Array(model) });
const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ message: Schema.String })),
);

export interface ConnectionRequest {
  apiKey: string;
  source: string;
  connection: string;
}

/**
 * The ids are what the replay of missed deliveries (hookdeck-replay.ts)
 * filters on; the OAuth Source's connection reuses `destinationId`.
 */
export type ConnectionResult =
  | { ok: true; sourceUrl: string; sourceId: string; connectionId: string; destinationId: string }
  | { ok: false; error: string };

class ApiFailure extends Error {}

/** `text` with every copy of `apiKey` replaced; an empty key leaves it whole. */
const redact = (text: string, apiKey: string) =>
  apiKey ? text.split(apiKey).join("[redacted]") : text;

/** The CLI destination the plugin needs, or why `destination` is not it. */
function mismatch(connection: string, destination: typeof Destination.Type): string | null {
  const path = destination.config?.path ?? null;
  if (destination.type === "CLI" && path === WEBHOOK_PATH) return null;
  const at = path === null ? "" : ` at ${path}`;
  return `Hookdeck ${connection} sends to ${destination.type ?? "a"} destination ${destination.name}${at}, not the CLI path ${WEBHOOK_PATH}; set hookdeckConnection to a new name`;
}

type Call = <S extends Schema.Top & { readonly DecodingServices: never }>(
  method: "GET" | "POST",
  path: string,
  schema: S,
  body?: unknown,
) => Promise<S["Type"]>;

/** Hookdeck API calls with `apiKey`; every failure is an ApiFailure. Aborting `signal` aborts them all. */
function client(fetch: typeof globalThis.fetch, apiKey: string, signal: AbortSignal): Call {
  return async (method, path, schema, body) => {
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
      throw new ApiFailure(`Hookdeck API unreachable: ${redact((error as Error).message, apiKey)}`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new ApiFailure(`Hookdeck rejected the API key (HTTP ${response.status})`);
    }
    if (!response.ok) {
      const message = Option.match(decodeMessage(text), {
        onNone: () => "",
        // Redacted whole before the cut, so no part of an echoed key survives it.
        onSome: (parsed) => `: ${redact(parsed.message, apiKey).slice(0, 300)}`,
      });
      throw new ApiFailure(
        `Hookdeck ${method} ${path.split("?")[0]} failed (HTTP ${response.status})${message}`,
      );
    }
    const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(schema))(text);
    if (Option.isNone(decoded)) {
      throw new ApiFailure(`Hookdeck ${method} ${path.split("?")[0]} answered unexpectedly`);
    }
    return decoded.value;
  };
}

const query = (params: Record<string, string>) => `?${new URLSearchParams(params)}`;

/**
 * Finds or creates the plugin's connection and returns the Source URL. Creates
 * the Source, the connection and its CLI destination only when missing. The
 * key goes to Hookdeck's API only; tests replace `fetch`. Aborting `signal`
 * aborts the request in flight and every later one.
 */
export async function ensureConnection(
  fetch: typeof globalThis.fetch,
  request: ConnectionRequest,
  signal: AbortSignal,
): Promise<ConnectionResult> {
  const name = request.connection || DEFAULT_CONNECTION;
  const call = client(fetch, request.apiKey, signal);
  try {
    const [source] = (await call("GET", `/sources${query({ name: request.source })}`, list(Source)))
      .models;
    if (source !== undefined) {
      const [existing] = (
        await call("GET", `/connections${query({ name, source_id: source.id })}`, list(Connection))
      ).models;
      if (existing !== undefined) {
        const error = mismatch(`connection ${name}`, existing.destination);
        return error === null
          ? {
              ok: true,
              sourceUrl: source.url,
              sourceId: source.id,
              connectionId: existing.id,
              destinationId: existing.destination.id,
            }
          : { ok: false, error };
      }
    }
    const [destination] = (await call("GET", `/destinations${query({ name })}`, list(Destination)))
      .models;
    if (destination !== undefined) {
      const error = mismatch(`destination name ${name}`, destination);
      if (error !== null) return { ok: false, error };
    }
    const created = await call("POST", "/connections", Connection, {
      name,
      ...(source === undefined ? { source: { name: request.source } } : { source_id: source.id }),
      ...(destination === undefined
        ? { destination: { name, type: "CLI", config: { path: WEBHOOK_PATH } } }
        : { destination_id: destination.id }),
    });
    const error = mismatch(`connection ${name}`, created.destination);
    return error === null
      ? {
          ok: true,
          sourceUrl: created.source.url,
          sourceId: created.source.id,
          connectionId: created.id,
          destinationId: created.destination.id,
        }
      : { ok: false, error };
  } catch (error) {
    if (error instanceof ApiFailure) return { ok: false, error: error.message };
    throw error;
  }
}

export interface OAuthSourceRequest {
  apiKey: string;
  /** The OAuth Source's name. */
  source: string;
  /** The webhook connection's name, which the OAuth Source's connection shares. */
  connection: string;
  /** The webhook connection's CLI destination, which the OAuth connection reuses. */
  destinationId: string;
}

/** `connectionId` is the connection the CLI must bind to deliver the redirect. */
export type OAuthSourceResult =
  | { ok: true; sourceUrl: string; connectionId: string }
  | { ok: false; error: string };

type Inspection =
  | { state: "ok"; sourceUrl: string; connectionId: string }
  /** No Source of that name, or the Source with no connection yet: setup creates it. */
  | { state: "missing"; sourceId: string | null }
  | { state: "refused"; error: string };

/** Reads the OAuth Source and its connections, and changes nothing. */
async function inspectOAuthSource(
  call: Call,
  request: Pick<OAuthSourceRequest, "source" | "connection">,
): Promise<Inspection> {
  const name = request.connection || DEFAULT_CONNECTION;
  const [source] = (await call("GET", `/sources${query({ name: request.source })}`, list(Source)))
    .models;
  if (source === undefined) return { state: "missing", sourceId: null };
  const problem = await sourceProblem(call, source, request.source);
  if (problem !== null) return { state: "refused", error: problem };
  // Every connection, whatever its name: each one receives the redirect.
  const { models } = await call(
    "GET",
    `/connections${query({ source_id: source.id })}`,
    list(Connection),
  );
  const error = connectionsProblem(models, name, request.source);
  if (error !== null) return { state: "refused", error };
  const [only] = models;
  return only === undefined
    ? { state: "missing", sourceId: source.id }
    : { state: "ok", sourceUrl: source.url, connectionId: only.id };
}

/**
 * Checks, with a fresh read and no writes, that the OAuth Source routes the
 * redirect to the plugin alone: GET allowed, exactly one active connection,
 * the plugin's. `bb linear install` runs it before every URL it issues.
 */
export async function verifyOAuthSource(
  fetch: typeof globalThis.fetch,
  request: Pick<OAuthSourceRequest, "apiKey" | "source" | "connection">,
  signal: AbortSignal,
): Promise<OAuthSourceResult> {
  // As the tunnel's own setup does, no error shows the key, whatever Hookdeck echoes.
  const refuse = (error: string) => ({ ok: false as const, error: redact(error, request.apiKey) });
  try {
    const found = await inspectOAuthSource(client(fetch, request.apiKey, signal), request);
    if (found.state === "ok") return { ok: true, ...found };
    if (found.state === "refused") return refuse(found.error);
    return refuse(`Hookdeck source ${request.source} has no connection for bb yet`);
  } catch (error) {
    if (error instanceof ApiFailure) return refuse(error.message);
    throw error;
  }
}

/** The checks an existing OAuth Source fails, or null. Fetches its detail when the list left out `config`. */
async function sourceProblem(
  call: Call,
  source: typeof Source.Type,
  name: string,
): Promise<string | null> {
  const fix = "set hookdeckOAuthSource to a new name";
  // A Source's config is optional in Hookdeck's model; the detail says what the list may omit.
  const config = source.config ?? (await call("GET", `/sources/${source.id}`, Source)).config;
  // Unset means Hookdeck's default methods, which exclude GET.
  if (!config?.allowed_http_methods?.includes("GET")) {
    return `Hookdeck source ${name} does not accept GET, which Linear's redirect uses; ${fix}`;
  }
  if (source.authenticated === true) {
    return `Hookdeck source ${name} verifies signatures, which Linear's redirect does not carry; ${fix}`;
  }
  return null;
}

/**
 * Why the OAuth Source's connections are not just the plugin's one, active
 * connection, or null. Hookdeck delivers a request to every connection of its
 * Source, so any other connection would receive the redirect's code and state.
 */
function connectionsProblem(
  connections: readonly (typeof Connection.Type)[],
  name: string,
  source: string,
): string | null {
  const [only] = connections;
  if (connections.length > 1 || (only !== undefined && only.name !== name)) {
    const names = connections.map((c) => c.name ?? c.id).join(", ");
    return `Hookdeck source ${source} has the connections ${names}; the OAuth source must have only the plugin's connection ${name}, since Hookdeck delivers the install's code to each. Remove the others or set hookdeckOAuthSource to a new name`;
  }
  if (only === undefined) return null;
  if (only.paused_at) {
    return `Hookdeck connection ${name} on ${source} is paused, so the install redirect would not reach bb; resume it in Hookdeck`;
  }
  return mismatch(`connection ${name} on ${source}`, only.destination);
}

/**
 * Finds or creates the OAuth Source and its connection to the webhook
 * connection's CLI destination, and returns the Source URL: the OAuth
 * callback URL. A new Source accepts GET only and answers the browser with
 * OAUTH_SOURCE_RESPONSE. An existing Source is checked, never changed: it
 * must accept GET, verify no signature, which a redirect cannot carry, and
 * have no connection but the plugin's, active one. Re-run while the tunnel
 * runs, so a connection paused or added later refuses installs.
 */
export async function ensureOAuthSource(
  fetch: typeof globalThis.fetch,
  request: OAuthSourceRequest,
  signal: AbortSignal,
): Promise<OAuthSourceResult> {
  const name = request.connection || DEFAULT_CONNECTION;
  const call = client(fetch, request.apiKey, signal);
  try {
    const found = await inspectOAuthSource(call, request);
    if (found.state === "ok") return { ok: true, ...found };
    if (found.state === "refused") return { ok: false, error: found.error };
    const created = await call("POST", "/connections", Connection, {
      name,
      ...(found.sourceId === null
        ? {
            source: {
              name: request.source,
              type: "WEBHOOK",
              config: {
                allowed_http_methods: ["GET"],
                custom_response: { content_type: "text", body: OAUTH_SOURCE_RESPONSE },
              },
            },
          }
        : { source_id: found.sourceId }),
      destination_id: request.destinationId,
    });
    const error = mismatch(`connection ${name} on ${request.source}`, created.destination);
    return error === null
      ? { ok: true, sourceUrl: created.source.url, connectionId: created.id }
      : { ok: false, error };
  } catch (error) {
    if (error instanceof ApiFailure) return { ok: false, error: error.message };
    throw error;
  }
}
