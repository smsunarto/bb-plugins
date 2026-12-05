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
 * API: https://hookdeck.com/docs/api (GET /sources, GET /connections,
 * GET /destinations, POST /connections).
 */
import { Option, Schema } from "effect";
import { DEFAULT_CONNECTION, HOOKDECK_API_URL, WEBHOOK_PATH } from "./settings.ts";

const TIMEOUT_MS = 15_000;

const Source = Schema.Struct({ id: Schema.String, url: Schema.String });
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

/** The ids are what the replay of missed deliveries (hookdeck-replay.ts) filters on. */
export type ConnectionResult =
  | { ok: true; sourceUrl: string; sourceId: string; connectionId: string }
  | { ok: false; error: string };

class ApiFailure extends Error {}

/** The CLI destination the plugin needs, or why `destination` is not it. */
function mismatch(connection: string, destination: typeof Destination.Type): string | null {
  const path = destination.config?.path ?? null;
  if (destination.type === "CLI" && path === WEBHOOK_PATH) return null;
  const at = path === null ? "" : ` at ${path}`;
  return `Hookdeck ${connection} sends to ${destination.type ?? "a"} destination ${destination.name}${at}, not the CLI path ${WEBHOOK_PATH}; set hookdeckConnection to a new name`;
}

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
  const call = async <S extends Schema.Top & { readonly DecodingServices: never }>(
    method: "GET" | "POST",
    path: string,
    schema: S,
    body?: unknown,
  ): Promise<S["Type"]> => {
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${HOOKDECK_API_URL}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${request.apiKey}`,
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
  const query = (params: Record<string, string>) => `?${new URLSearchParams(params)}`;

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
          ? { ok: true, sourceUrl: source.url, sourceId: source.id, connectionId: existing.id }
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
        }
      : { ok: false, error };
  } catch (error) {
    if (error instanceof ApiFailure) return { ok: false, error: error.message };
    throw error;
  }
}
