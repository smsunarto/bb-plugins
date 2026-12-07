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
const Connection = Schema.Struct({ id: Schema.String, source: Source, destination: Destination });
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
      throw new ApiFailure(`Hookdeck API unreachable: ${(error as Error).message}`);
    }
    if (response.status === 401 || response.status === 403) {
      throw new ApiFailure(`Hookdeck rejected the API key (HTTP ${response.status})`);
    }
    if (!response.ok) {
      const message = Option.match(decodeMessage(text), {
        onNone: () => "",
        onSome: (parsed) => `: ${parsed.message.slice(0, 300)}`,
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

export type OAuthSourceResult = { ok: true; sourceUrl: string } | { ok: false; error: string };

/**
 * Finds or creates the OAuth Source and its connection to the webhook
 * connection's CLI destination, and returns the Source URL: the OAuth
 * callback URL. A new Source accepts GET only and answers the browser with
 * OAUTH_SOURCE_RESPONSE. An existing Source is checked, never changed: it
 * must accept GET and verify no signature, which a redirect cannot carry.
 */
export async function ensureOAuthSource(
  fetch: typeof globalThis.fetch,
  request: OAuthSourceRequest,
  signal: AbortSignal,
): Promise<OAuthSourceResult> {
  const name = request.connection || DEFAULT_CONNECTION;
  const call = client(fetch, request.apiKey, signal);
  const fix = "set hookdeckOAuthSource to a new name";
  try {
    const [source] = (await call("GET", `/sources${query({ name: request.source })}`, list(Source)))
      .models;
    if (source !== undefined) {
      // Hookdeck may leave `config` out of a listed Source; only a list without GET refuses.
      const methods = source.config?.allowed_http_methods;
      if (methods && !methods.includes("GET")) {
        return {
          ok: false,
          error: `Hookdeck source ${request.source} does not accept GET, which Linear's redirect uses; ${fix}`,
        };
      }
      if (source.authenticated === true) {
        return {
          ok: false,
          error: `Hookdeck source ${request.source} verifies signatures, which Linear's redirect does not carry; ${fix}`,
        };
      }
      const [existing] = (
        await call("GET", `/connections${query({ name, source_id: source.id })}`, list(Connection))
      ).models;
      if (existing !== undefined) {
        const error = mismatch(`connection ${name} on ${request.source}`, existing.destination);
        return error === null ? { ok: true, sourceUrl: source.url } : { ok: false, error };
      }
    }
    const created = await call("POST", "/connections", Connection, {
      name,
      ...(source === undefined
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
        : { source_id: source.id }),
      destination_id: request.destinationId,
    });
    const error = mismatch(`connection ${name} on ${request.source}`, created.destination);
    return error === null ? { ok: true, sourceUrl: created.source.url } : { ok: false, error };
  } catch (error) {
    if (error instanceof ApiFailure) return { ok: false, error: error.message };
    throw error;
  }
}
