/**
 * Linear's OAuth redirect, as the listener receives it: the browser's GET to
 * the plugin's OAuth Source, which `hookdeck listen` forwards with its query
 * unchanged (see hookdeck-api.ts and webhook.ts).
 *
 * Anyone who can reach a Hookdeck Source can send this request, so the
 * single-use `state` that `bb linear install` recorded is its only
 * authentication. It is consumed before the code is exchanged, so a replay,
 * including one from Hookdeck's own request log, never reaches Linear. The
 * code is worth nothing without the client secret, which only bb holds.
 *
 * The answer goes to Hookdeck, not to the browser, which sees the Source's
 * fixed response. So the outcome of every callback that carried a valid state
 * is recorded for `bb linear status`; a callback with a bad state is not, since
 * anyone could send one.
 */
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import { Effect } from "effect";
import { Linear } from "./linear.ts";

/** What `status` shows about the last install callback. */
export interface OAuthCallbackOutcome {
  at: number;
  ok: boolean;
  message: string;
}

export interface OAuthCallbackDeps {
  runtime: PluginRuntime<Linear>;
  now: () => number;
}

/** `bb linear install` makes a state of 32 random bytes in base64url. */
const STATE = /^[A-Za-z0-9_-]{43}$/u;
/** Linear's codes are short; this bounds what an anonymous caller can make bb send. */
const CODE = /^[\x21-\x7e]{1,512}$/u;

/**
 * `handle` answers Linear's OAuth redirect, in plain text that never echoes
 * the request; `last` is the outcome of the last one with a valid state.
 */
export function oauthCallbacks(deps: OAuthCallbackDeps) {
  let last: OAuthCallbackOutcome | null = null;
  const record = (outcome: Omit<OAuthCallbackOutcome, "at">) => {
    last = { at: deps.now(), ...outcome };
  };
  const handle = async (query: URLSearchParams): Promise<{ status: number; body: string }> => {
    const state = query.get("state") ?? "";
    const code = query.get("code") ?? "";
    // The shape check comes first, so junk never reaches the store.
    if (!STATE.test(state)) return { status: 400, body: "not a Linear OAuth redirect" };
    if (query.has("error")) {
      const known = await deps.runtime.run(Linear.use((linear) => linear.denyInstall(state)));
      if (!known) return { status: 400, body: "unknown or expired install link" };
      record({
        ok: false,
        message: "Linear did not authorize the install. Run `bb linear install` again.",
      });
      return { status: 200, body: "denial recorded" };
    }
    if (!CODE.test(code)) return { status: 400, body: "not a Linear OAuth redirect" };
    return deps.runtime.run(
      Linear.use((linear) => linear.completeInstall({ code, state })).pipe(
        Effect.match({
          onFailure: (error) => {
            if (error.badState) return { status: 400, body: "unknown or expired install link" };
            record({ ok: false, message: error.message });
            return { status: 422, body: "install failed" };
          },
          onSuccess: (install) => {
            record({
              ok: true,
              message: `Installed in the Linear workspace ${install.organizationName} as ${install.appUserName}.`,
            });
            return { status: 200, body: "installed" };
          },
        }),
      ),
    );
  };
  return { handle, last: () => last };
}
