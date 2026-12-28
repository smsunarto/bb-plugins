/**
 * The plugin's Linear identity: installing the app into a workspace, keeping
 * each workspace's tokens fresh, and calling GraphQL as the app user. Callers
 * name a workspace; token storage, refresh, and rotation stay in here.
 */
import { randomBytes } from "node:crypto";
import { Context, Effect, Fiber, FiberMap, Layer, Option, Schema } from "effect";
import {
  type Fetch,
  graphql,
  IDENTITY_QUERY,
  Identity,
  LINEAR_AUTHORIZE_URL,
  LinearRateLimited,
  type LinearRequestError,
  OAuthTokenError,
  requestToken,
  SCOPES,
  VIEWER_QUERY,
  Viewer,
} from "./linear-http.ts";
import { type Admission, DEFAULT_BLOCK_MS, RateGate } from "./rate-gate.ts";
import type { Settings } from "./settings.ts";
import type { Installation, Store } from "./store.ts";

/** The scheduled refresh renews tokens that expire within this window. */
export const REFRESH_AHEAD_MS = 2 * 60 * 60_000;
/** A call refreshes first when its token expires within this window. */
const CALL_MARGIN_MS = 5 * 60_000;
/** Waits after a failed refresh: 1, 2, 4 … minutes, at most 30. */
export const refreshBackoffMs = (failures: number) =>
  Math.min(60_000 * 2 ** Math.max(0, failures - 1), 30 * 60_000);

export interface LinearDeps {
  fetch: Fetch;
  now: () => number;
  store: Store;
  settings: () => Promise<Settings>;
  /**
   * The OAuth callback URL Linear redirects to (the OAuth Source's URL), or
   * why an install cannot be started now.
   */
  redirectUri: () => Promise<{ ok: true; url: string } | { ok: false; error: string }>;
}

/**
 * An install or a callback could not proceed; `message` is safe to show.
 * `badState` marks a callback whose state was unknown, used or expired: it
 * proves nothing about who sent it, so it is not reported as an install attempt.
 */
export class InstallError extends Schema.TaggedError<InstallError>()("InstallError", {
  message: Schema.String,
  badState: Schema.optional(Schema.Boolean),
}) {}

/**
 * No usable access token for the workspace. `reason` says what fixes it:
 * install, configure the client, reinstall, or wait for the next retry.
 */
export class TokenUnavailable extends Schema.TaggedError<TokenUnavailable>()("TokenUnavailable", {
  organizationId: Schema.String,
  reason: Schema.Literals(["not-installed", "not-configured", "reinstall", "refresh-failing"]),
  detail: Schema.NullOr(Schema.String),
}) {
  override get message() {
    const fix = {
      "not-installed": "the workspace is not installed; run `bb linear install`",
      "not-configured": "set clientId and clientSecret with `bb plugin config linear-agent`",
      reinstall: "Linear rejected the refresh token; run `bb linear install` again",
      "refresh-failing": "refreshing the access token keeps failing",
    }[this.reason];
    return `No Linear token for ${this.organizationId}: ${fix}${this.detail ? ` (${this.detail})` : ""}`;
  }
}

export type LinearCallError = LinearRequestError | TokenUnavailable;

const describe = (error: { _tag: string; message: string }) => `${error._tag}: ${error.message}`;

function withProbe(gate: ((headers: Headers) => void) | undefined, options: RequestOptions) {
  const observe = options.observeHeaders;
  if (!observe) return gate;
  return (headers: Headers) => {
    gate?.(headers);
    observe(headers);
  };
}

type RequestOptions = Admission & {
  noAuthRetry?: boolean;
  observeHeaders?: (headers: Headers) => void;
};

export class Linear extends Context.Service<
  Linear,
  {
    /** Records a single-use state and returns the URL that installs the app. */
    startInstall(): Effect.Effect<{ url: string; redirectUri: string }, InstallError>;
    /** Consumes the state of a redirect in which Linear reports a denial; whether it was valid. */
    denyInstall(state: string): Effect.Effect<boolean>;
    /** Finishes the install Linear redirected back with. */
    completeInstall(callback: {
      code: string;
      state: string;
    }): Effect.Effect<Installation, InstallError>;
    /** A current access token, refreshing it first when it is about to expire. */
    accessToken(organizationId: string): Effect.Effect<string, TokenUnavailable>;
    /** Refreshes every token due soon. Failures are recorded on the installation. */
    refreshDue(): Effect.Effect<{ refreshed: number; failed: number }>;
    /**
     * Runs a GraphQL operation as the workspace's app user, through the
     * workspace's rate gate (rate-gate.ts). A closed gate fails at once with
     * `LinearRateLimited` naming when to try again; nothing waits here.
     */
    request<S extends Schema.Top & { readonly DecodingServices: never }>(
      organizationId: string,
      operation: { query: string; variables?: Record<string, unknown> },
      schema: S,
      admission?: RequestOptions,
    ): Effect.Effect<S["Type"], LinearCallError>;
    dataHeadroom(organizationId: string): Effect.Effect<number>;
    /** Smoke test: the app user the workspace's token acts as. */
    viewer(organizationId: string): Effect.Effect<{ id: string; name: string }, LinearCallError>;
  }
>()("linear-agent/server/Linear") {
  static readonly layer = (deps: LinearDeps) =>
    Layer.effect(
      Linear,
      Effect.gen(function* () {
        const { store, now } = deps;
        // One refresh per workspace at a time: Linear rotates the refresh token on
        // every refresh, so a second concurrent refresh would spend a dead token.
        const refreshing = yield* FiberMap.make<string, string, TokenUnavailable>();
        const startRefresh = yield* FiberMap.runtime(refreshing)<never>();

        const clientOf = (settings: Settings) =>
          settings.clientId && settings.clientSecret
            ? { clientId: settings.clientId, clientSecret: settings.clientSecret }
            : null;

        /**
         * Records a refresh failure on the row it refreshed. When a reinstall
         * replaced that row meanwhile, the failure is not recorded and the new
         * row's token is used if it is current.
         */
        const failRefresh = (
          install: Installation,
          error: string,
          terminal: boolean,
          rejected: string | null,
        ): Effect.Effect<string, TokenUnavailable> =>
          Effect.suspend(() => {
            const { organizationId } = install;
            const recorded = store.recordRefreshFailure(organizationId, install.refreshToken, {
              state: terminal ? "reinstall" : "retrying",
              error,
              nextRefreshAt: terminal
                ? null
                : now() + refreshBackoffMs(install.refreshFailures + 1),
            });
            const current = recorded ? install : store.installation(organizationId);
            const usable =
              current !== null &&
              current.refreshState !== "reinstall" &&
              (recorded ? !terminal : true) &&
              current.expiresAt > now() &&
              current.accessToken !== rejected;
            return Effect.logWarning(
              `Refreshing the Linear token for ${install.organizationName} failed (${error})${recorded ? "" : "; a reinstall replaced the tokens meanwhile"}`,
            ).pipe(
              Effect.andThen(
                // A token that has not expired, and was not just rejected, still works.
                usable && current !== null
                  ? Effect.succeed(current.accessToken)
                  : Effect.fail(
                      new TokenUnavailable({
                        organizationId,
                        reason: terminal && recorded ? "reinstall" : "refresh-failing",
                        detail: error,
                      }),
                    ),
              ),
            );
          });

        /** `rejected`: the access token Linear just refused, which must not be handed back. */
        const refresh = (
          install: Installation,
          rejected: string | null,
        ): Effect.Effect<string, TokenUnavailable> =>
          Effect.gen(function* () {
            const { organizationId } = install;
            const client = clientOf(yield* Effect.promise(deps.settings));
            if (client === null) {
              return yield* failRefresh(
                install,
                "the Linear OAuth client is not configured: set clientId and clientSecret",
                false,
                rejected,
              );
            }
            const result = yield* Effect.result(
              requestToken(
                deps.fetch,
                client,
                { grant_type: "refresh_token", refresh_token: install.refreshToken },
                now(),
              ),
            );
            if (result._tag === "Failure") {
              const error = result.failure;
              // Linear lets a refresh token be retried for 30 minutes, so any
              // failure but invalid_grant keeps the current tokens for a retry.
              const terminal = error instanceof OAuthTokenError && error.code === "invalid_grant";
              return yield* failRefresh(install, describe(error), terminal, rejected);
            }
            const grant = result.success;
            if (store.rotateTokens(organizationId, install.refreshToken, grant, now())) {
              return grant.accessToken;
            }
            // The row changed while the request ran (a reinstall); use what it holds now.
            const current = store.installation(organizationId);
            return current === null
              ? yield* new TokenUnavailable({
                  organizationId,
                  reason: "not-installed",
                  detail: null,
                })
              : current.accessToken;
          });

        const sharedRefresh = (install: Installation, rejected: string | null) =>
          Effect.suspend(() => {
            const running = FiberMap.getUnsafe(refreshing, install.organizationId);
            const fiber = Option.isSome(running)
              ? running.value
              : startRefresh(install.organizationId, refresh(install, rejected));
            return Fiber.join(fiber);
          });

        /**
         * A usable access token. `rejected` is the token Linear just answered
         * 401 for: it forces a refresh, unless another caller already replaced
         * it or a failed refresh is still backing off.
         */
        const tokenFor = (organizationId: string, rejected: string | null) =>
          Effect.gen(function* () {
            const install = store.installation(organizationId);
            if (install === null) {
              return yield* new TokenUnavailable({
                organizationId,
                reason: "not-installed",
                detail: null,
              });
            }
            if (install.refreshState === "reinstall") {
              return yield* new TokenUnavailable({
                organizationId,
                reason: "reinstall",
                detail: install.refreshError,
              });
            }
            if (rejected !== null && install.accessToken !== rejected) return install.accessToken;
            const time = now();
            const fresh = install.expiresAt - time > CALL_MARGIN_MS;
            const backingOff = install.nextRefreshAt !== null && install.nextRefreshAt > time;
            const tokenWorks = install.expiresAt > time && rejected === null;
            if (backingOff || (fresh && rejected === null)) {
              if (tokenWorks) return install.accessToken;
              return yield* new TokenUnavailable({
                organizationId,
                reason: "refresh-failing",
                detail: install.refreshError,
              });
            }
            return yield* sharedRefresh(install, rejected);
          });

        const startInstall = Effect.fn("Linear.startInstall")(function* () {
          const settings = yield* Effect.promise(deps.settings);
          const client = clientOf(settings);
          if (client === null) {
            return yield* new InstallError({
              message:
                "Set clientId and clientSecret first: `bb plugin config linear-agent set clientId <id>`.",
            });
          }
          const redirect = yield* Effect.promise(deps.redirectUri);
          if (!redirect.ok) return yield* new InstallError({ message: redirect.error });
          const redirectUri = redirect.url;
          const state = randomBytes(32).toString("base64url");
          store.putOAuthState(state, redirectUri, now());
          const url = new URL(LINEAR_AUTHORIZE_URL);
          url.search = new URLSearchParams({
            client_id: client.clientId,
            redirect_uri: redirectUri,
            response_type: "code",
            scope: SCOPES.join(","),
            state,
            actor: "app",
            prompt: "consent",
          }).toString();
          return { url: url.toString(), redirectUri };
        });

        const completeInstall = Effect.fn("Linear.completeInstall")(function* (callback: {
          code: string;
          state: string;
        }) {
          // Consumed before the exchange, so a replayed callback never reaches Linear.
          const pending = store.takeOAuthState(callback.state, now());
          if (pending === null) {
            return yield* new InstallError({
              message:
                "This install link expired or was already used. Run `bb linear install` again.",
              badState: true,
            });
          }
          const client = clientOf(yield* Effect.promise(deps.settings));
          if (client === null) {
            return yield* new InstallError({ message: "clientId and clientSecret are not set." });
          }
          const failed = (error: { _tag: string; message: string }) =>
            Effect.logWarning(`Linear install failed: ${describe(error)}`).pipe(
              Effect.andThen(
                Effect.fail(
                  new InstallError({ message: `Linear refused the install (${error.message}).` }),
                ),
              ),
            );
          const grant = yield* requestToken(
            deps.fetch,
            client,
            {
              grant_type: "authorization_code",
              code: callback.code,
              redirect_uri: pending.redirectUri,
            },
            now(),
          ).pipe(Effect.catch(failed));
          const identity = yield* graphql(
            deps.fetch,
            grant.accessToken,
            { query: IDENTITY_QUERY },
            Identity,
            now,
          ).pipe(Effect.catch(failed));
          store.putInstallation(
            {
              organizationId: identity.organization.id,
              organizationName: identity.organization.name,
              organizationUrlKey: identity.organization.urlKey,
              appUserId: identity.viewer.id,
              appUserName: identity.viewer.name,
              ...grant,
            },
            now(),
          );
          yield* Effect.logInfo(
            `Installed as ${identity.viewer.name} in Linear workspace ${identity.organization.name}`,
          );
          const installed = store.installation(identity.organization.id);
          return installed ?? (yield* new InstallError({ message: "The install was not saved." }));
        });

        const refreshDue = Effect.fn("Linear.refreshDue")(function* () {
          let refreshed = 0;
          let failed = 0;
          for (const install of store.installations()) {
            const time = now();
            if (install.refreshState === "reinstall") continue;
            if (install.expiresAt - time > REFRESH_AHEAD_MS) continue;
            if (install.nextRefreshAt !== null && install.nextRefreshAt > time) continue;
            const before = install.refreshToken;
            const outcome = yield* Effect.result(sharedRefresh(install, null));
            const after = store.installation(install.organizationId);
            if (outcome._tag === "Success" && after !== null && after.refreshToken !== before) {
              refreshed += 1;
            } else {
              failed += 1;
            }
          }
          return { refreshed, failed };
        });

        const gate = new RateGate({
          load: (key) => Number(store.meta(key)) || null,
          save: (key, until) => store.setMeta(key, String(until)),
        });
        const admitData = (organizationId: string, endpoint: string, options: RequestOptions) =>
          gate.admitData(organizationId, now(), !!options.stream, endpoint, options.reserve);
        /** A refusal says what spent the allowance, so the next shortage can be read from the log. */
        const logSpending = (organizationId: string) =>
          Effect.suspend(() => {
            const line = gate.spending(organizationId, now());
            return line === null ? Effect.void : Effect.logWarning(line);
          });
        const request = <S extends Schema.Top & { readonly DecodingServices: never }>(
          organizationId: string,
          operation: { query: string; variables?: Record<string, unknown> },
          schema: S,
          admission: RequestOptions = {},
        ): Effect.Effect<S["Type"], LinearCallError> => {
          const reservation = admission.data
            ? admitData(organizationId, admission.data, admission)
            : gate.admitSession(organizationId, now(), admission);
          if (typeof reservation === "number")
            return logSpending(organizationId).pipe(
              Effect.andThen(
                Effect.fail(new LinearRateLimited({ retryAfterMs: reservation, local: true })),
              ),
            );
          return authorized(organizationId, operation, schema, reservation, admission).pipe(
            Effect.ensuring(Effect.sync(() => reservation(null))),
            Effect.tapError((error) =>
              Effect.sync(() => {
                if (error._tag !== "LinearRateLimited" || error.local) return;
                const at = now();
                gate.block(organizationId, at + (error.retryAfterMs ?? DEFAULT_BLOCK_MS), at);
              }),
            ),
          );
        };
        const authorized = <S extends Schema.Top & { readonly DecodingServices: never }>(
          organizationId: string,
          operation: { query: string; variables?: Record<string, unknown> },
          schema: S,
          observe: (headers: Headers | null) => void,
          options: RequestOptions,
        ): Effect.Effect<S["Type"], LinearCallError> =>
          tokenFor(organizationId, null).pipe(
            Effect.flatMap((token) =>
              graphql(deps.fetch, token, operation, schema, now, withProbe(observe, options)).pipe(
                // A revoked or rotated-away token: retry once, and only with a
                // different token, so a failed refresh never replays the call.
                Effect.catchTag("LinearUnauthorized", (unauthorized) =>
                  // A data mutation may already have executed before a selection failed.
                  options.noAuthRetry
                    ? Effect.fail(unauthorized)
                    : tokenFor(organizationId, token).pipe(
                        Effect.flatMap((replacement) => {
                          if (replacement === token) return Effect.fail(unauthorized);
                          const retry = options.data
                            ? admitData(organizationId, options.data, options)
                            : undefined;
                          if (typeof retry === "number")
                            return Effect.fail(
                              new LinearRateLimited({ retryAfterMs: retry, local: true }),
                            );
                          return graphql(
                            deps.fetch,
                            replacement,
                            operation,
                            schema,
                            now,
                            withProbe(retry, options),
                          ).pipe(Effect.ensuring(Effect.sync(() => retry?.(null))));
                        }),
                      ),
                ),
              ),
            ),
          );

        return Linear.of({
          dataHeadroom: (org) => Effect.sync(() => gate.dataHeadroom(org, now())),
          startInstall,
          denyInstall: (state) => Effect.sync(() => store.takeOAuthState(state, now()) !== null),
          completeInstall,
          accessToken: (organizationId) => tokenFor(organizationId, null),
          refreshDue,
          request,
          viewer: (organizationId) =>
            request(organizationId, { query: VIEWER_QUERY }, Viewer).pipe(
              Effect.map((data) => data.viewer),
            ),
        });
      }),
    );
}
