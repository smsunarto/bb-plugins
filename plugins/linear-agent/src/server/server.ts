import { makePluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, SubscriptionRef } from "effect";
import { linearCli } from "./cli.ts";
import { Linear } from "./linear.ts";
import type { Fetch } from "./linear-http.ts";
import { join } from "node:path";
import { runTunnel, type TunnelConfig, type TunnelStatus } from "./hookdeck.ts";
import { registerSessions } from "./session-runtime.ts";
import {
  CALLBACK_ROUTE,
  LINEAR_API_ORIGIN,
  loopbackOriginProblem,
  missingSettings,
  type Settings,
  settingsDescriptors,
} from "./settings.ts";
import { openStore } from "./store.ts";
import { type ListenerState, runListener } from "./webhook.ts";

export interface LinearAgentOptions {
  /** Tests answer Linear's and Hookdeck's endpoints with a fake. */
  fetch?: Fetch;
  now?: () => number;
}

/** The OAuth callback lives on bb's origin, so it answers plain text and never echoes input. */
function plain(status: number, body: string): Response {
  return new Response(`${body}\n`, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

export function linearAgentPlugin(options: LinearAgentOptions = {}) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const now = options.now ?? Date.now;
    const settings = bb.settings.define(settingsDescriptors);
    const readSettings = () => settings.get();
    const store = openStore(bb.storage);
    const appUrl = () => bb.server.experimental_appUrl;

    const initial = await readSettings();
    const missing = missingSettings(initial);
    if (missing.length > 0) {
      bb.status.needsConfiguration(
        `Set ${missing.join(", ")} with \`bb plugin config linear-agent set <key> <value>\`; README.md lists where each comes from.`,
      );
    }

    let latest: Settings = initial;
    // Every request the plugin makes carries a credential (Linear's client
    // secret or tokens, the Hookdeck API key), so none follows a redirect: a
    // redirect could carry it to another origin.
    const injected = options.fetch ?? globalThis.fetch;
    const baseFetch: Fetch = (input, init) => injected(input, { ...init, redirect: "error" });
    // `linearApiUrl` (loopback only, for tests) stands in for Linear's API origin.
    // The check repeats here so a stored value that bypassed the schema can never
    // send tokens or the client secret anywhere but the loopback interface.
    const linearFetch: Fetch = async (input, init) => {
      const url = String(input);
      const origin = latest.linearApiUrl;
      if (!origin || !url.startsWith(`${LINEAR_API_ORIGIN}/`)) return baseFetch(input, init);
      const problem = loopbackOriginProblem(origin);
      if (problem !== null) throw new Error(`linearApiUrl ${problem}; refusing to call it`);
      return baseFetch(`${origin.replace(/\/+$/, "")}${url.slice(LINEAR_API_ORIGIN.length)}`, init);
    };

    const runtime = await makePluginRuntime(
      bb,
      Linear.layer({
        fetch: linearFetch,
        now,
        store,
        settings: readSettings,
        appUrl,
      }),
    );

    let listener: ListenerState = { state: "stopped" };
    let tunnel: TunnelStatus | null = null;

    const sessions = registerSessions(bb, runtime, {
      store,
      now,
      settings: () => latest,
      appUrl,
      fetch: baseFetch,
    });

    const port = Effect.runSync(SubscriptionRef.make(initial.webhookPort));
    const tunnelConfig = Effect.runSync(SubscriptionRef.make<TunnelConfig | null>(null));
    // The tunnel restarts only when one of its own inputs changes: every restart
    // is a gap in which Hookdeck has no CLI to deliver to.
    let tunnelKey = "null";
    const syncTunnel = () => {
      const next: TunnelConfig | null =
        latest.hookdeckApiKey && listener.state === "listening"
          ? {
              apiKey: latest.hookdeckApiKey,
              source: latest.hookdeckSource,
              connection: latest.hookdeckConnection,
              command: latest.hookdeckPath,
              port: listener.port,
            }
          : null;
      const key = JSON.stringify(next);
      if (key === tunnelKey) return;
      tunnelKey = key;
      runtime.fork(SubscriptionRef.set(tunnelConfig, next));
    };
    settings.onChange((next) => {
      // A restored OAuth client unblocks refreshes that failed without one at once.
      if (next.clientId !== latest.clientId || next.clientSecret !== latest.clientSecret) {
        store.clearRefreshBackoff();
      }
      latest = next;
      runtime.fork(SubscriptionRef.set(port, next.webhookPort));
      syncTunnel();
    });

    bb.background.service("webhook-listener", {
      start: runtime.service(
        runListener(
          {
            store,
            now,
            // onChange keeps `latest` current, so a delivery reads no settings file.
            webhookSecret: () => latest.webhookSecret,
            log: (line) => bb.log.warn(line),
            appended: sessions.wake,
          },
          port,
          (next) => {
            listener = next;
            syncTunnel();
          },
        ),
      ),
    });

    bb.background.service("hookdeck-tunnel", {
      start: runtime.service(
        runTunnel(
          {
            fetch: baseFetch,
            directory: join(bb.storage.experimental_directory(), "hookdeck"),
            now,
            log: (line) => bb.log.debug(`hookdeck: ${line}`),
            update: (next) => {
              tunnel = next;
              sessions.onTunnel(next);
            },
          },
          tunnelConfig,
        ),
      ),
    });

    // Tokens last 24 h; checking every 15 minutes renews them two hours ahead.
    // A run with a failed refresh fails, so bb records the schedule as failing.
    bb.background.schedule("refresh-tokens", "*/15 * * * *", async () => {
      const { failed } = await runtime.run(Linear.use((linear) => linear.refreshDue()));
      if (failed > 0) {
        throw new Error(
          `${failed} Linear token refresh${failed === 1 ? "" : "es"} failed; \`bb linear status\` shows why`,
        );
      }
    });

    bb.http.route(
      "GET",
      CALLBACK_ROUTE,
      async (context) => {
        const query = new URL(context.req.url).searchParams;
        if (query.has("error")) return plain(400, "Linear did not authorize the install.");
        const code = query.get("code");
        const state = query.get("state");
        if (!code || !state) return plain(400, "This is not a Linear OAuth redirect.");
        return runtime.run(
          Linear.use((linear) => linear.completeInstall({ code, state })).pipe(
            Effect.match({
              onFailure: (error) => plain(400, error.message),
              onSuccess: (install) =>
                plain(
                  200,
                  `bb is installed in the Linear workspace ${install.organizationName} as ${install.appUserName}. You can close this tab.`,
                ),
            }),
          ),
        );
      },
      // The browser's top-level redirect carries no Origin, which "local" admits;
      // the single-use state is what authenticates it.
      { auth: "local" },
    );

    bb.cli.register(
      linearCli({
        runtime,
        store,
        settings: readSettings,
        appUrl,
        listener: () => listener,
        tunnel: () => tunnel,
        replay: sessions.replay,
        now,
      }),
    );
  };
}

export default linearAgentPlugin();
