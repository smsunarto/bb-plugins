/**
 * Linear's two HTTP APIs as the plugin uses them: the OAuth token endpoint and
 * GraphQL. Errors never carry tokens, secrets, request bodies, or headers,
 * because the effect bridge logs failures in full.
 */
import { Effect, Schema } from "effect";

export const LINEAR_AUTHORIZE_URL = "https://linear.app/oauth/authorize";
export const LINEAR_TOKEN_URL = "https://api.linear.app/oauth/token";
export const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

/** Delegation and @mention need the two `app:` scopes; `actor=app` forbids `admin`. */
export const SCOPES = ["read", "write", "app:assignable", "app:mentionable"] as const;

/** Bounds every request to Linear, well under bb's handler deadlines. */
const REQUEST_TIMEOUT_MS = 15_000;

export type Fetch = typeof globalThis.fetch;

export class LinearNetworkError extends Schema.TaggedError<LinearNetworkError>()(
  "LinearNetworkError",
  { message: Schema.String },
) {}

/** The token endpoint refused. `code` is Linear's OAuth `error`, e.g. `invalid_grant`. */
export class OAuthTokenError extends Schema.TaggedError<OAuthTokenError>()("OAuthTokenError", {
  status: Schema.Number,
  code: Schema.NullOr(Schema.String),
}) {
  override get message() {
    return `Linear's token endpoint answered ${this.status}${this.code ? ` (${this.code})` : ""}`;
  }
}

/** Linear rate-limited the request; retry after `retryAfterMs` when known. */
export class LinearRateLimited extends Schema.TaggedError<LinearRateLimited>()(
  "LinearRateLimited",
  { retryAfterMs: Schema.NullOr(Schema.Number), local: Schema.optional(Schema.Literal(true)) },
) {
  override get message() {
    return `Linear rate-limited the request${this.retryAfterMs === null ? "" : `; retry in ${Math.ceil(this.retryAfterMs / 1000)} s`}`;
  }
}

/** The access token was rejected (HTTP 401 or an AUTHENTICATION_ERROR). */
export class LinearUnauthorized extends Schema.TaggedError<LinearUnauthorized>()(
  "LinearUnauthorized",
  {},
) {
  override get message() {
    return "Linear rejected the access token";
  }
}

export class LinearGraphqlError extends Schema.TaggedError<LinearGraphqlError>()(
  "LinearGraphqlError",
  {
    status: Schema.Number,
    messages: Schema.Array(Schema.String),
    codes: Schema.optional(Schema.Array(Schema.String)),
  },
) {
  override get message() {
    return `Linear GraphQL error (${this.status}): ${this.messages.join("; ") || "no message"}`;
  }
}

export type LinearRequestError =
  | LinearNetworkError
  | LinearRateLimited
  | LinearUnauthorized
  | LinearGraphqlError;

const post = (fetch: Fetch, url: string, init: RequestInit) =>
  Effect.tryPromise({
    try: (signal) =>
      fetch(url, {
        ...init,
        method: "POST",
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      }),
    catch: (cause) =>
      new LinearNetworkError({
        message: `${url}: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

const readJson = (url: string, response: Response) =>
  Effect.tryPromise({
    try: () => response.json() as Promise<unknown>,
    catch: () =>
      new LinearNetworkError({ message: `${url}: answered ${response.status} without JSON` }),
  });

const TokenResponse = Schema.Struct({
  access_token: Schema.String,
  refresh_token: Schema.String,
  expires_in: Schema.Number,
  scope: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
});

const TokenErrorBody = Schema.Struct({ error: Schema.optional(Schema.String) });

export interface TokenGrant {
  accessToken: string;
  refreshToken: string;
  /** Epoch ms, from `expires_in` and the time the request started. */
  expiresAt: number;
  scope: string;
}

/**
 * Exchanges a grant at Linear's token endpoint. `grant` carries the
 * grant-specific fields (`code` + `redirect_uri`, or `refresh_token`).
 */
export const requestToken = Effect.fnUntraced(function* (
  fetch: Fetch,
  client: { clientId: string; clientSecret: string },
  grant:
    | { grant_type: "authorization_code"; code: string; redirect_uri: string }
    | { grant_type: "refresh_token"; refresh_token: string },
  now: number,
) {
  const response = yield* post(fetch, LINEAR_TOKEN_URL, {
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({
      ...grant,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    }),
  });
  const body = yield* readJson(LINEAR_TOKEN_URL, response).pipe(
    Effect.catchTag("LinearNetworkError", (error) =>
      response.ok ? Effect.fail(error) : Effect.succeed(null),
    ),
  );
  if (!response.ok) {
    const code = Schema.decodeUnknownOption(TokenErrorBody)(body).pipe((option) =>
      option._tag === "Some" ? (option.value.error ?? null) : null,
    );
    return yield* new OAuthTokenError({ status: response.status, code });
  }
  const token = yield* Schema.decodeUnknownEffect(TokenResponse)(body).pipe(
    Effect.mapError(
      () => new LinearNetworkError({ message: `${LINEAR_TOKEN_URL}: unexpected token response` }),
    ),
  );
  return {
    accessToken: token.access_token,
    refreshToken: token.refresh_token,
    expiresAt: now + token.expires_in * 1000,
    scope:
      token.scope === undefined
        ? SCOPES.join(",")
        : typeof token.scope === "string"
          ? token.scope
          : token.scope.join(","),
  } satisfies TokenGrant;
});

const GraphqlBody = Schema.Struct({
  data: Schema.optional(Schema.Unknown),
  errors: Schema.optional(
    Schema.Array(
      Schema.Struct({
        message: Schema.optional(Schema.String),
        extensions: Schema.optional(Schema.Struct({ code: Schema.optional(Schema.String) })),
      }),
    ),
  ),
});

/** `Retry-After` seconds, else the request bucket's reset time (epoch ms). */
function retryAfterMs(headers: Headers, now: number): number | null {
  const seconds = Number(headers.get("retry-after"));
  if (headers.has("retry-after") && Number.isFinite(seconds)) return seconds * 1000;
  const reset = Number(headers.get("x-ratelimit-requests-reset"));
  return headers.has("x-ratelimit-requests-reset") && Number.isFinite(reset)
    ? Math.max(0, reset - now)
    : null;
}

/**
 * Runs one GraphQL operation with `accessToken` and decodes `data` with
 * `schema`. Rate limits are told apart by HTTP 429 or the `RATELIMITED` code,
 * whichever Linear sends.
 */
export const graphql = Effect.fnUntraced(function* <
  S extends Schema.Top & { readonly DecodingServices: never },
>(
  fetch: Fetch,
  accessToken: string,
  operation: { query: string; variables?: Record<string, unknown> },
  schema: S,
  now: () => number,
  observe?: (headers: Headers) => void,
) {
  const response = yield* post(fetch, LINEAR_GRAPHQL_URL, {
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify(operation),
  });
  observe?.(response.headers);
  const raw = yield* readJson(LINEAR_GRAPHQL_URL, response).pipe(
    Effect.catchTag("LinearNetworkError", (error) =>
      response.ok ? Effect.fail(error) : Effect.succeed(null),
    ),
  );
  const body = Schema.decodeUnknownOption(GraphqlBody)(raw).pipe((option) =>
    option._tag === "Some" ? option.value : { data: undefined, errors: undefined },
  );
  const codes = new Set((body.errors ?? []).map((error) => error.extensions?.code));
  if (response.status === 429 || codes.has("RATELIMITED")) {
    return yield* new LinearRateLimited({ retryAfterMs: retryAfterMs(response.headers, now()) });
  }
  if (response.status === 401 || codes.has("AUTHENTICATION_ERROR")) {
    return yield* new LinearUnauthorized();
  }
  if (!response.ok || (body.errors?.length ?? 0) > 0 || body.data == null) {
    return yield* new LinearGraphqlError({
      status: response.status,
      codes: [...codes].filter((code) => code !== undefined),
      messages: (body.errors ?? []).map((error) => error.message ?? "unknown error"),
    });
  }
  return yield* Schema.decodeUnknownEffect(schema)(body.data).pipe(
    Effect.mapError(
      (issue) =>
        new LinearGraphqlError({
          status: response.status,
          messages: [`unexpected response shape: ${issue.message}`],
        }),
    ),
  );
});

/** The app user and workspace a token acts in. */
export const Identity = Schema.Struct({
  viewer: Schema.Struct({ id: Schema.String, name: Schema.String }),
  organization: Schema.Struct({ id: Schema.String, name: Schema.String, urlKey: Schema.String }),
});

export const IDENTITY_QUERY = `query Identity { viewer { id name } organization { id name urlKey } }`;

export const Viewer = Schema.Struct({
  viewer: Schema.Struct({ id: Schema.String, name: Schema.String }),
});

export const VIEWER_QUERY = `query Viewer { viewer { id name } }`;
