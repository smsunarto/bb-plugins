import { makePluginRuntime, type PluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, SubscriptionRef } from "effect";
import { linearCli } from "./cli.ts";
import { Linear } from "./linear.ts";
import type { Fetch } from "./linear-http.ts";
import { join } from "node:path";
import { runTunnel, type TunnelConfig, type TunnelStatus } from "./hookdeck.ts";
import { type OAuthSourceResult, verifyOAuthSource } from "./hookdeck-api.ts";
import { issueApi } from "./issue-api.ts";
import { registerRpc, registerData } from "./rpc.ts";
import { registerSessions, type SessionRuntimeDeps } from "./session-runtime.ts";
import { registerTools } from "./tools.ts";
import { oauthCallbacks } from "./oauth-callback.ts";
import {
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
  /** How often a ready OAuth Source is checked again; tests shorten it. */
  oauthRecheckMs?: number;
  now?: () => number;
}

/**
 * Linear redirects the install to the OAuth Source, so an install needs the
 * tunnel up, its CLI bound to the OAuth connection, and, read fresh from
 * Hookdeck before every URL, that connection still the Source's only route.
 * A cached check could hand the code to a connection added since. The tunnel
 * is read again after that read, since the CLI can exit while it runs.
 */
async function redirectFor(
  currentTunnel: () => TunnelStatus | null,
  verify: () => Promise<OAuthSourceResult>,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const refuse = (why: string) => ({
    ok: false as const,
    error: `Linear redirects the install to bb through Hookdeck, and ${why}. \`bb linear status\` shows the tunnel; run \`bb linear install\` again once it is connected.`,
  });
  /** Why `tunnel` cannot take the redirect, or null. */
  const unready = (tunnel: TunnelStatus | null): string | null => {
    const connected = tunnel?.state.state === "connected";
    if (tunnel?.oauthSourceUrl && tunnel.oauthListening && connected) return null;
    return (
      tunnel?.oauthError ??
      (connected
        ? "the Hookdeck OAuth source is not set up yet"
        : `the Hookdeck tunnel is ${tunnel === null ? "stopped" : tunnel.state.state}`)
    );
  };
  const before = unready(currentTunnel());
  if (before !== null) return refuse(before);
  const fresh = await verify();
  if (!fresh.ok) return refuse(fresh.error);
  const tunnel = currentTunnel();
  const after = unready(tunnel);
  if (after !== null) return refuse(after);
  if (
    fresh.connectionId !== tunnel?.oauthBoundConnectionId ||
    fresh.sourceUrl !== tunnel.oauthSourceUrl
  ) {
    return refuse("the Hookdeck OAuth connection changed; the CLI is restarting on the new one");
  }
  return { ok: true, url: fresh.sourceUrl };
}

/**
 * The session lanes (session-runtime.ts), and what bb threads use to act in
 * Linear (phase 5): the agent tools (tools.ts), the linked-issue card's reads
 * and `bb linear session start` (rpc.ts, outbound.ts).
 */
function registerLinearWork(
  bb: BbPluginApi,
  runtime: PluginRuntime<Linear>,
  deps: Omit<SessionRuntimeDeps, "issues" | "linked" | "issueChanged">,
) {
  const issues = issueApi({ now: deps.now });
  // The card's reads refresh when a session links its thread or bb changes
  // its issue (rpc.ts); the RPC registers after the lanes it serves.
  let card: Pick<ReturnType<typeof registerRpc>, "linked" | "issueChanged"> = {
    linked: () => {},
    issueChanged: () => {},
  };
  const issueChanged = (organizationId: string, issueId: string) =>
    card.issueChanged(organizationId, issueId);
  const sessions = registerSessions(bb, runtime, {
    ...deps,
    issues,
    linked: (threadId) => card.linked(threadId),
    issueChanged,
  });
  card = registerRpc(bb, {
    runtime,
    store: deps.store,
    issues,
    now: deps.now,
    startSession: sessions.startSession,
    secrets: sessions.secrets,
  });
  registerTools(bb, {
    runtime,
    store: deps.store,
    issues,
    now: deps.now,
    secrets: sessions.secrets,
    wake: sessions.wake,
    issueChanged,
  });
  return sessions;
}

export function linearAgentPlugin(options: LinearAgentOptions = {}) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const now = options.now ?? Date.now;
    const settings = bb.settings.define(settingsDescriptors);
    const readSettings = () => settings.get();
    const store = openStore(bb.storage, now);
    const appUrl = () => bb.server.experimental_appUrl;

    const initial = await readSettings();
    const missing = missingSettings(initial);
    if (missing.length > 0) {
      bb.status.needsConfiguration(
        `Set ${missing.join(", ")} with \`bb plugin config linear-agent set <key> <value>\`; README.md lists where each comes from.`,
      );
    }

    let latest: Settings = initial;
    const currentSettings = () => latest;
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

    let listener: ListenerState = { state: "stopped" };
    let tunnel: TunnelStatus | null = null;

    const runtime = await makePluginRuntime(
      bb,
      Linear.layer({
        fetch: linearFetch,
        now,
        store,
        settings: readSettings,
        // Linear redirects the browser to the OAuth Source, so an install needs
        // the tunnel up: a redirect Hookdeck takes while no CLI listens is dropped.
        redirectUri: () =>
          redirectFor(
            () => tunnel,
            () =>
              verifyOAuthSource(
                baseFetch,
                {
                  apiKey: latest.hookdeckApiKey ?? "",
                  source: latest.hookdeckOAuthSource,
                  connection: latest.hookdeckConnection,
                },
                AbortSignal.timeout(20_000),
              ),
          ),
      }),
    );

    const oauth = oauthCallbacks({ runtime, now });

    const sessions = registerLinearWork(bb, runtime, {
      store,
      now,
      settings: currentSettings,
      appUrl,
      fetch: baseFetch,
    });

    const { appended, data, issues } = registerData(
      bb,
      runtime,
      store,
      baseFetch,
      sessions.wake,
      currentSettings,
    );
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
              oauthSource: latest.hookdeckOAuthSource,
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
            appended,
            oauthCallback: oauth.handle,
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
            ...(options.oauthRecheckMs === undefined
              ? {}
              : { oauthRecheckMs: options.oauthRecheckMs }),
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

    bb.cli.register(
      linearCli({
        data,
        issues,
        appUrl,
        getThread: threadReader(bb),
        runtime,
        store,
        settings: readSettings,
        listener: () => listener,
        tunnel: () => tunnel,
        lastCallback: oauth.last,
        replay: sessions.replay,
        now,
        startSession: sessions.startSession,
      }),
    );
  };
}

export default linearAgentPlugin();

function threadReader(bb: BbPluginApi) {
  return (threadId: string) => bb.sdk.threads.get({ threadId });
}
