/**
 * `bb linear`: install the app, show its state, and check the token works.
 * Output never contains a secret or a token; settings appear as names only.
 */
import { cliCommand, defineCli, PluginCliError } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import { migrate } from "./migrate.ts";
import { dataProbe, type ProbeData } from "./data-probe.ts";
import type { Cache } from "./issues/cache.ts";
import { issueCommands } from "./issues/cli.ts";
import { Linear } from "./linear.ts";
import type { TunnelState, TunnelStatus } from "./hookdeck.ts";
import { isWorking, pendingWrites, type SessionRow } from "./session-store.ts";
import type { OAuthCallbackOutcome } from "./oauth-callback.ts";
import type { StartInput, StartResult } from "./outbound.ts";
import { DEFAULT_CONNECTION, missingSettings, parseProjectMap, type Settings } from "./settings.ts";
import { OAUTH_STATE_TTL_MS, type Store } from "./store.ts";
import type { ListenerState } from "./webhook.ts";

/** The last sweep for deliveries Hookdeck dropped while the tunnel was down. */
export interface ReplayStatus {
  at: number;
  checked: number;
  retried: number;
  /** Requests Hookdeck never confirmed redelivering; tried again on the next connection. */
  gaveUp: number;
  error: string | null;
}

export interface CliDeps {
  data: ProbeData;
  /** The task API's cache, which `bb linear issue` reads and writes through. */
  issues: Cache;
  appUrl: () => string | null;
  getThread: (threadId: string) => Promise<{ projectId: string }>;
  runtime: PluginRuntime<Linear>;
  store: Store;
  settings: () => Promise<Settings>;
  listener: () => ListenerState;
  tunnel: () => TunnelStatus | null;
  /** The last install callback that carried a valid state. */
  lastCallback: () => OAuthCallbackOutcome | null;
  replay: () => ReplayStatus | null;
  now: () => number;
  /** `session start` (outbound.ts). */
  startSession: (input: StartInput) => Promise<StartResult>;
}

/** What a session is doing, in one word, from its row; `isWorking` orders the list the same way. */
function sessionStatus(session: SessionRow): string {
  if (session.state !== "running") return session.state;
  if (isWorking(session)) return "working";
  return session.lastActivityType === "error" ? "errored" : "responded";
}

function sessionSummary(session: SessionRow, conversation: readonly string[]) {
  return {
    sessionId: session.sessionId,
    issue: session.issueIdentifier ?? session.issueId,
    projectId: session.projectId,
    /** `linear`: delegated or mentioned in Linear. `bb`: `bb linear session start` linked its thread. */
    origin: session.origin,
    /**
     * The rule that chose the project (mapping, suggestion, default) and why;
     * `started-from-bb` for a session bb started on its own thread;
     * `unrecorded` for a project chosen before routing was recorded.
     */
    route:
      session.origin === "bb"
        ? { rule: "started-from-bb", detail: null }
        : session.routeRule !== null
          ? { rule: session.routeRule, detail: session.routeDetail }
          : session.projectId !== null
            ? { rule: "unrecorded", detail: null }
            : null,
    threadId: session.threadId,
    state: sessionStatus(session),
    lastActivity: session.lastActivityType,
    lastActivityAt: iso(session.lastActivityAt),
    activities: session.activityCount,
    ackLagMs: session.ackLagMs,
    threadUrl: session.threadUrl,
    prUrl: session.prUrl,
    /**
     * Exactly-once writes Linear has not confirmed, and the follow-ups, stops
     * and replies the conversation still owes; each is retried until done.
     */
    pending: [...pendingWrites(session), ...conversation],
    error: session.error,
  };
}

const median = (values: readonly number[]) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? null;
};

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/** Everything `status` reports, with no secret values. */
export async function readStatus(deps: CliDeps, eventLimit: number, sessionLimit = 10) {
  const settings = await deps.settings();
  const missing = missingSettings(settings);
  const now = deps.now();
  return {
    configured: missing.length === 0,
    missingSettings: missing,
    // The OAuth Source's URL: what the Linear OAuth app must list as a callback URL.
    oauthCallbackUrl: deps.tunnel()?.oauthSourceUrl ?? null,
    oauth: {
      source: settings.hookdeckOAuthSource,
      error: deps.tunnel()?.oauthError ?? null,
      /** Whether the running `hookdeck listen` forwards the OAuth Source; install needs it. */
      listening: deps.tunnel()?.oauthListening ?? false,
      lastCallback: (() => {
        const last = deps.lastCallback();
        return last === null ? null : { ...last, at: iso(last.at) };
      })(),
    },
    listener: deps.listener(),
    hookdeck: hookdeckStatus(settings, deps.tunnel(), deps.listener()),
    installations: deps.store.installations().map((install) => ({
      workspace: install.organizationName,
      urlKey: install.organizationUrlKey,
      organizationId: install.organizationId,
      appUser: { id: install.appUserId, name: install.appUserName },
      scope: install.scope,
      installedAt: iso(install.installedAt),
      tokenExpiresAt: iso(install.expiresAt),
      tokenExpired: install.expiresAt <= now,
      lastRefreshAt: iso(install.refreshedAt),
      refresh: {
        state: install.refreshState,
        error: install.refreshError,
        failures: install.refreshFailures,
        nextAttemptAt: iso(install.nextRefreshAt),
      },
    })),
    linearApi: settings.linearApiUrl || null,
    routing: routingStatus(settings),
    sessions: {
      ackLagMs: (() => {
        const lags = deps.store.ackLags(20);
        return { last: lags[0] ?? null, median: median(lags), samples: lags.length };
      })(),
      // Active sessions first, chosen in SQL before the limit.
      list: deps.store
        .statusSessions(sessionLimit)
        .map((session) =>
          sessionSummary(session, deps.store.conversationPending(session.sessionId)),
        ),
    },
    replay: (() => {
      const replay = deps.replay();
      return replay === null ? null : { ...replay, at: iso(replay.at) };
    })(),
    events: {
      total: deps.store.eventCount(),
      recent: deps.store.recentEvents(eventLimit).map((event) => ({
        type: event.type,
        action: event.action,
        receivedAt: iso(event.receivedAt),
        organizationId: event.organizationId,
        agentSessionId: event.agentSessionId,
        // Linear's signed send time to the listener's receipt, through Hookdeck.
        latencyMs: event.receivedAt - event.webhookTimestamp,
        hookdeckEventId: event.hookdeckEventId,
        hookdeckAttempt: event.hookdeckAttempt,
      })),
    },
  };
}

/** The settings that pick a session's project, in the order the rules apply. */
function routingStatus(settings: Settings) {
  const parsed = parseProjectMap(settings.projectMap);
  return {
    projectMap: parsed.ok
      ? parsed.entries.map((entry) => ({
          workspace: entry.workspace,
          team: entry.team,
          label: entry.label,
          projectId: entry.projectId,
        }))
      : [],
    projectMapError: parsed.ok ? null : parsed.error,
    suggestionConfidence: settings.routingConfidence,
    defaultProject: settings.defaultProject || null,
  };
}

function routingLines(status: Status): string[] {
  const { routing } = status;
  const map =
    routing.projectMap.length === 0
      ? ["  1. Team map: empty"]
      : [
          "  1. Team map:",
          ...routing.projectMap.map(
            (entry) =>
              `       ${entry.workspace === null ? "" : `${entry.workspace}:`}${entry.team}${entry.label === null ? "" : `/${entry.label}`} → ${entry.projectId}`,
          ),
        ];
  return [
    "Routing (first rule that picks a project wins):",
    ...(routing.projectMapError ? [`  Team map INVALID: ${routing.projectMapError}`] : map),
    `  2. Linear repository suggestion at confidence ≥ ${routing.suggestionConfidence}`,
    `  3. Default project: a workspace's own (workspace:*), else ${routing.defaultProject ?? "none"}`,
  ];
}

/** The tunnel as `status` reports it. The webhook URL to give Linear is `sourceUrl`. */
function hookdeckStatus(settings: Settings, tunnel: TunnelStatus | null, listener: ListenerState) {
  const state: TunnelState | { state: "waiting-for-listener" } =
    tunnel === null
      ? { state: "stopped" }
      : tunnel.state.state === "not-configured" &&
          settings.hookdeckApiKey &&
          listener.state !== "listening"
        ? { state: "waiting-for-listener" }
        : tunnel.state;
  return {
    source: settings.hookdeckSource,
    connection: settings.hookdeckConnection || DEFAULT_CONNECTION,
    state: {
      ...state,
      ...("since" in state ? { since: iso(state.since) } : {}),
      ...("retryAt" in state ? { retryAt: iso(state.retryAt) } : {}),
    },
    sourceUrl: tunnel?.sourceUrl ?? null,
    lastError: tunnel?.lastError ?? null,
    lastForward: tunnel?.lastForward
      ? { ...tunnel.lastForward, at: iso(tunnel.lastForward.at) }
      : null,
    restarts: tunnel?.restarts ?? 0,
  };
}

type Status = Awaited<ReturnType<typeof readStatus>>;

function tunnelLines(hookdeck: Status["hookdeck"]): string[] {
  const { state } = hookdeck;
  const describe: Record<string, string> = {
    "not-configured": "not configured (set hookdeckApiKey)",
    "waiting-for-listener": "waiting for the listener",
    "setting-up": "setting up (checking the CLI and the Hookdeck connection)",
    starting: "starting",
    connected: "connected",
    reconnecting: "RECONNECTING",
    "not-installed": "CLI NOT FOUND (install hookdeck or set hookdeckPath)",
    exited: "EXITED, restarting",
    "setup-failed": "SETUP FAILED",
    stopped: "stopped",
  };
  const detail = "retryAt" in state && state.retryAt ? `; retry at ${state.retryAt}` : "";
  const lines = [
    `Hookdeck tunnel: ${describe[state.state] ?? state.state}${detail} (source ${hookdeck.source}, connection ${hookdeck.connection})`,
    `Webhook URL (Hookdeck source): ${hookdeck.sourceUrl ?? "(shown once the plugin has set up its Hookdeck connection)"}`,
  ];
  if (hookdeck.lastError) lines.push(`  Last Hookdeck error: ${hookdeck.lastError}`);
  if (hookdeck.lastForward) {
    lines.push(
      `  Last forward: ${hookdeck.lastForward.at} → ${hookdeck.lastForward.status} in ${hookdeck.lastForward.ms} ms`,
    );
  }
  return lines;
}

function oauthLines(status: Status): string[] {
  const { oauth } = status;
  const lines = [
    `OAuth callback URL (register it on the Linear OAuth app): ${status.oauthCallbackUrl ?? `(shown once the plugin has set up its Hookdeck source ${oauth.source})`}`,
  ];
  if (oauth.error) lines.push(`  OAuth source NOT SET UP: ${oauth.error}`);
  const last = oauth.lastCallback;
  if (last)
    lines.push(`  Last install callback: ${last.at} ${last.ok ? "ok" : "FAILED"}: ${last.message}`);
  return lines;
}

function listenerLine(listener: ListenerState): string {
  if (listener.state === "listening") return `Listener: up on 127.0.0.1:${listener.port}`;
  if (listener.state === "failed")
    return `Listener: DOWN on port ${listener.port} (${listener.error})`;
  return "Listener: stopped";
}

function installationLines(install: Status["installations"][number]): string[] {
  const { refresh } = install;
  const refreshLine =
    refresh.state === "ok"
      ? `  Refresh: ok${install.lastRefreshAt ? `, last at ${install.lastRefreshAt}` : ""}`
      : refresh.state === "retrying"
        ? `  Refresh: FAILING (${refresh.failures} attempts; next at ${refresh.nextAttemptAt}): ${refresh.error}`
        : `  Refresh: STOPPED, reinstall with \`bb linear install\`: ${refresh.error}`;
  return [
    `Installed workspace: ${install.workspace} (${install.urlKey})`,
    `  App user: ${install.appUser.name} (${install.appUser.id})`,
    `  Access token expires: ${install.tokenExpiresAt}${install.tokenExpired ? " (EXPIRED)" : ""}`,
    refreshLine,
  ];
}

function eventLine(event: Status["events"]["recent"][number]): string {
  const action = event.action ? `/${event.action}` : "";
  const session = event.agentSessionId ? `  session ${event.agentSessionId}` : "";
  return `  ${event.receivedAt}  ${event.type}${action}${session}  (+${(event.latencyMs / 1000).toFixed(1)} s after Linear sent it)`;
}

type SessionStatus = Status["sessions"]["list"][number];

/** One session in `status`: issue, state, project and the rule that chose it, thread, activity. */
function sessionLine(session: SessionStatus): string {
  const when = session.lastActivityAt ? `last activity ${session.lastActivityAt}` : "no activity";
  const route =
    session.route === null
      ? ""
      : `  project ${session.projectId ?? "-"} (${session.route.rule}${session.route.detail ? `: ${session.route.detail}` : ""})`;
  const pr = session.prUrl ? `  PR ${session.prUrl}` : "";
  const pending = session.pending.length > 0 ? `  pending: ${session.pending.join(", ")}` : "";
  const error = session.error ? `  (${session.error.slice(0, 120)})` : "";
  return `  ${session.issue ?? "(no issue)"}  ${session.state}${route}  thread ${session.threadId ?? "-"}  ${when}${pr}${pending}${error}`;
}

function sessionLines(status: Status): string[] {
  const { ackLagMs, list } = status.sessions;
  const lag =
    ackLagMs.last === null
      ? "no session acknowledged yet"
      : `last ${ackLagMs.last} ms, median ${ackLagMs.median ?? 0} ms over ${ackLagMs.samples} (Linear allows 10 s)`;
  const lines = [`Session acknowledgement lag (Linear sent → thought posted): ${lag}`];
  const { replay } = status;
  if (replay !== null) {
    lines.push(
      `Hookdeck replay at ${replay.at}: checked ${replay.checked}, redelivered ${replay.retried}${replay.gaveUp > 0 ? `, ${replay.gaveUp} unconfirmed until the tunnel reconnects` : ""}${replay.error ? `, FAILED: ${replay.error}` : ""}`,
    );
  }
  lines.push(list.length === 0 ? "Sessions: none" : "Sessions (working first):");
  for (const session of list) lines.push(sessionLine(session));
  return lines;
}

function formatStatus(status: Status): string {
  const configured = status.configured
    ? "Configured: yes"
    : `Configured: no (missing ${status.missingSettings.join(", ")})`;
  const installs =
    status.installations.length === 0
      ? ["Installed workspace: none (run `bb linear install`)"]
      : status.installations.flatMap(installationLines);
  const lines = [
    configured,
    ...oauthLines(status),
    listenerLine(status.listener),
    ...tunnelLines(status.hookdeck),
    "",
    ...installs,
    "",
    `Webhook events: ${status.events.total} logged`,
    ...status.events.recent.map(eventLine),
    "",
    ...routingLines(status),
    "",
    ...sessionLines(status),
  ];
  if (status.linearApi) lines.unshift(`Linear API: ${status.linearApi} (TESTING override)`);
  return `${lines.join("\n")}\n`;
}

const json = { type: "boolean", description: "Print JSON instead of text." } as const;

export function linearCli(deps: CliDeps) {
  const required = (description: string) =>
    ({ type: "string", required: true, description }) as const;
  const common = {
    plan: required("Preflight plan path"),
    checkpoint: required("Checkpoint path"),
    json: { ...json, description: "Print compact JSON." },
  };
  const wait = {
    type: "integer",
    min: 0,
    max: 2147483647,
    default: 0,
    description: "Maximum wait in milliseconds per rate-limited call",
  } as const;
  return defineCli({
    name: "linear",
    summary:
      "Work with Linear issues, install bb as a Linear agent, and inspect its webhook ingress",
    commands: {
      ...issueCommands(deps.issues),
      "migrate apply": cliCommand({
        summary: "Import a sealed Tasks export",
        options: {
          ...common,
          export: required("Export NDJSON path"),
          meta: { type: "string", description: "Export metadata path" },
          manifest: required("Output manifest path"),
          "confirm-plan": required("First 12 hex digits of plan SHA-256"),
          "confirm-teams": required("Sorted comma-separated team keys"),
          "max-wait-ms": wait,
        },
        run: ({ options }, ctx) => migrate(deps, options, ctx.signal),
      }),
      "migrate status": cliCommand({
        summary: "Inspect a Tasks migration checkpoint",
        options: common,
        run: ({ options }, ctx) => migrate(deps, options, ctx.signal),
      }),
      "migrate quarantine": cliCommand({
        summary: "Archive imported issues",
        options: {
          ...common,
          "confirm-quarantine": required("First 12 hex digits of plan SHA-256"),
          "max-wait-ms": wait,
        },
        run: ({ options }, ctx) => migrate(deps, options, ctx.signal),
      }),
      "data-probe": cliCommand({
        summary:
          "Measure Linear data RPCs by creating and archiving a disposable issue (BBP forbidden)",
        options: {
          team: { type: "string", required: true, description: "Disposable team key." },
          "confirm-disposable": {
            type: "string",
            required: true,
            description: "Repeat the disposable team key.",
          },
          delegate: {
            type: "boolean",
            description:
              "Verify app delegation and session suppression instead of comment pagination.",
          },
          comments: {
            type: "integer",
            min: 1,
            max: 500,
            default: 105,
            description: "Number of sequential comments (1-500).",
          },
          json: { ...json, description: "Print compact JSON (default is formatted JSON)." },
        },
        async run({ options }) {
          const report = await dataProbe(
            deps.data,
            options.team,
            options["confirm-disposable"],
            options.comments,
            options.delegate,
          );
          return {
            exitCode: report.error ? 1 : 0,
            stdout: JSON.stringify(report, null, options.json ? 0 : 2) + "\n",
            stderr: report.error ? report.error + "\n" : "",
          };
        },
      }),
      install: cliCommand({
        summary: "Print the URL that installs bb into a Linear workspace as an agent app",
        description:
          "A Linear workspace admin opens the URL and approves. Linear then redirects the browser to the plugin's Hookdeck OAuth source, which forwards the redirect to bb; bb stores the workspace's tokens. The browser needs no bb session. The URL works once and expires after 15 minutes; it needs the Hookdeck tunnel connected.",
        options: { json },
        async run(input, ctx) {
          const result = await deps.runtime.run(
            Linear.use((linear) => linear.startInstall()).pipe(
              Effect.catchTag("InstallError", (error) =>
                Effect.fail(new PluginCliError(error.message, { code: "install_unavailable" })),
              ),
            ),
            ctx.signal,
          );
          const minutes = OAUTH_STATE_TTL_MS / 60_000;
          if (input.options.json) {
            return {
              exitCode: 0,
              stdout: `${JSON.stringify({ authorizeUrl: result.url, redirectUri: result.redirectUri, expiresInMinutes: minutes })}\n`,
            };
          }
          return {
            exitCode: 0,
            stdout: [
              "Open this URL as a Linear workspace admin and approve the install:",
              "",
              result.url,
              "",
              `Linear redirects to ${result.redirectUri} (the plugin's Hookdeck OAuth source).`,
              "That exact URL must be a callback URL on the Linear OAuth app.",
              `The link works once and expires in ${minutes} minutes.`,
              "The page Hookdeck shows afterwards cannot tell whether the install worked; `bb linear status` does.",
              "",
            ].join("\n"),
          };
        },
      }),
      status: cliCommand({
        summary:
          "Show configuration, the installed workspace, token expiry, listener, recent webhook events, and Linear agent sessions",
        options: {
          events: {
            type: "integer",
            min: 0,
            max: 100,
            default: 10,
            description: "How many recent webhook events to show (0-100).",
          },
          sessions: {
            type: "integer",
            min: 0,
            max: 100,
            default: 10,
            description: "How many Linear agent sessions to show, active ones first (0-100).",
          },
          json,
        },
        async run(input) {
          const status = await readStatus(deps, input.options.events, input.options.sessions);
          return {
            exitCode: 0,
            stdout: input.options.json
              ? `${JSON.stringify(status, null, 2)}\n`
              : formatStatus(status),
          };
        },
      }),
      "session start": cliCommand({
        summary:
          "Start a Linear agent session on an issue for a bb thread, and mirror the thread into it",
        description:
          "Creates an agent session on the existing issue as the installed Linear app (agentSessionCreateOnIssue) and links it to the thread: the current thread when run from one, else --thread. From then on the thread's progress, plan and final replies show in the session on the issue, as for a session started from Linear; what the thread did before does not. A backlog or unstarted issue moves to its team's first started state. A thread links to one session.",
        positionals: [
          {
            name: "issue",
            description: "The issue: its identifier (ENG-123) or id.",
            required: true,
          },
        ],
        options: {
          thread: {
            type: "string",
            description: "The bb thread to link; defaults to the thread running the command.",
          },
          workspace: {
            type: "string",
            description: "Workspace url key; required when more than one is installed.",
          },
          json,
        },
        async run(input, ctx) {
          const threadId = input.options.thread ?? ctx.threadId;
          if (!threadId) {
            throw new PluginCliError("No thread to link.", {
              code: "thread_required",
              hint: "Run it from a bb thread, or pass --thread <id>.",
            });
          }
          const result = await deps.startSession({
            threadId,
            issue: String(input.positionals.issue),
            ...(input.options.workspace ? { workspace: input.options.workspace } : {}),
          });
          if (!result.ok) {
            throw new PluginCliError(result.error, {
              code: result.mayExist ? "session_may_exist" : "session_not_started",
            });
          }
          return {
            exitCode: 0,
            stdout: input.options.json
              ? `${JSON.stringify({ threadId, ...result })}\n`
              : `Linked thread ${threadId} to a Linear session on ${result.issue.identifier} (${result.issue.title}).\n${result.sessionUrl ?? result.issue.url}\n`,
          };
        },
      }),
      whoami: cliCommand({
        summary: "Call Linear as the app user (viewer { id name }) to check the token works",
        options: {
          workspace: {
            type: "string",
            description:
              "Workspace url key or organization id; required when more than one is installed.",
          },
          json,
        },
        async run(input, ctx) {
          const installs = deps.store.installations();
          const wanted = input.options.workspace;
          const install =
            wanted === undefined
              ? installs.length === 1
                ? installs[0]
                : undefined
              : installs.find(
                  (i) => i.organizationUrlKey === wanted || i.organizationId === wanted,
                );
          if (install === undefined) {
            throw new PluginCliError(
              installs.length === 0 ? "No Linear workspace is installed." : "Pick a workspace.",
              {
                code: "workspace_not_found",
                hint:
                  installs.length === 0
                    ? "Run `bb linear install`."
                    : `Pass --workspace with one of: ${installs.map((i) => i.organizationUrlKey).join(", ")}`,
              },
            );
          }
          const viewer = await deps.runtime.run(
            Linear.use((linear) => linear.viewer(install.organizationId)).pipe(
              Effect.mapError(
                (error) => new PluginCliError(error.message, { code: "linear_request_failed" }),
              ),
            ),
            ctx.signal,
          );
          return {
            exitCode: 0,
            stdout: input.options.json
              ? `${JSON.stringify({ workspace: install.organizationUrlKey, viewer })}\n`
              : `${viewer.name} (${viewer.id}) in ${install.organizationName}\n`,
          };
        },
      }),
    },
  });
}
