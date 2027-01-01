import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { createProject } from "./fake-hookdeck-api.mjs";
import {
  connectTunnel,
  DAY_MS,
  fakeLinear,
  freePort,
  HOOKDECK_API,
  type HookdeckApi,
  identityReply,
  killGroup,
  loadPlugin,
  oauthRedirect,
  readHookdeckCalls as listenRuns,
  readStatusJson as readStatus,
  realClock,
  registerCleanups,
  SECRETS,
  seedInstall,
  T0,
  waitFor,
} from "./fixtures.ts";

const disposers = registerCleanups();

async function load(options: Parameters<typeof loadPlugin>[0]) {
  const loaded = await loadPlugin(options);
  disposers.push(() => loaded.harness.lifecycle.dispose());
  return loaded;
}

const tokenGrant = (n: number) => ({
  body: {
    access_token: `access-${n}`,
    refresh_token: `refresh-${n}`,
    expires_in: 86_399,
    scope: "read,write,app:assignable,app:mentionable",
    token_type: "Bearer",
  },
});

/** Loads the plugin with the listener and the tunnel running and connected. */
async function connected(options: Parameters<typeof loadPlugin>[0]) {
  const loaded = await load(options);
  const tunnel = await connectTunnel(loaded, (dispose) => disposers.push(dispose));
  return { ...loaded, ...tunnel };
}

async function startInstall(harness: Awaited<ReturnType<typeof load>>["harness"]) {
  const printed = await harness.behavior.runCli(["install", "--json"]);
  expect(printed.exitCode).toBe(0);
  const parsed = JSON.parse(printed.stdout) as { authorizeUrl: string; redirectUri: string };
  return { ...parsed, state: new URL(parsed.authorizeUrl).searchParams.get("state") ?? "" };
}

async function listen(server: Server): Promise<number> {
  const port = await freePort();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  disposers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return port;
}

describe("bb linear install", () => {
  test(
    "prints an actor=app authorize URL that redirects to the OAuth Source, and the redirect Hookdeck forwards stores the tokens",
    { timeout: 15_000 },
    async () => {
      const linear = fakeLinear({
        token: () => tokenGrant(1),
        graphql: ({ token }) => (token === "access-1" ? identityReply : { status: 401, body: {} }),
      });
      const { harness, store, dir } = await connected({ fetch: linear.fetch });

      const { authorizeUrl, redirectUri, state } = await startInstall(harness);
      const url = new URL(authorizeUrl);
      expect(url.origin + url.pathname).toBe("https://linear.app/oauth/authorize");
      expect(url.searchParams.get("actor")).toBe("app");
      expect(url.searchParams.get("scope")).toBe("read,write,app:assignable,app:mentionable");
      expect(url.searchParams.get("client_id")).toBe("client-123");
      expect(url.searchParams.get("response_type")).toBe("code");
      // The OAuth Source's URL, not a bb URL: the browser needs no bb session.
      expect(redirectUri).toBe("https://hkdk.events/fake-linear-agent-oauth");
      expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
      expect(state.length).toBeGreaterThanOrEqual(43);
      expect((await readStatus(harness)).oauthCallbackUrl).toBe(redirectUri);

      // The browser's GET reaches the OAuth Source; the fake CLI forwards it as Hookdeck does.
      writeFileSync(
        join(dir, "deliver-oauth.json"),
        JSON.stringify({
          method: "GET",
          source: "linear-agent-oauth",
          query: `code=SENTINEL-code-4b1d&state=${encodeURIComponent(state)}`,
          headers: {},
        }),
      );
      const shown = await waitFor(
        () => readStatus(harness),
        (s) => s.oauth.lastCallback !== null && s.hookdeck.lastForward !== null,
      );
      expect(shown.oauth.lastCallback).toMatchObject({
        ok: true,
        message: "Installed in the Linear workspace Acme as bb.",
      });
      expect(shown.hookdeck.lastForward?.status).toBe(200);

      const [exchange] = linear.tokenCalls();
      expect(exchange?.form).toEqual({
        grant_type: "authorization_code",
        code: "SENTINEL-code-4b1d",
        redirect_uri: redirectUri,
        client_id: "client-123",
        client_secret: expect.any(String),
      });
      expect(store.installation("org-1")).toMatchObject({
        organizationName: "Acme",
        appUserId: "app-user-1",
        accessToken: "access-1",
        refreshToken: "refresh-1",
        expiresAt: T0 + 86_399_000,
        refreshState: "ok",
      });
      // The CLI prints the forwarded URL whole; neither code nor state reaches the log or status.
      const text = [
        ...harness.inspection.logEntries.map((entry) => entry.message),
        (await harness.behavior.runCli(["status"])).stdout,
      ].join("\n");
      expect(text).toContain("GET http://localhost:");
      expect(text).toContain("?[query-removed]");
      expect(text).not.toContain("SENTINEL-code-4b1d");
      expect(text).not.toContain(state);
      expect(text).toContain("Last install callback: ");
    },
  );

  test("a paused OAuth connection refuses install with the reason", async () => {
    const project = createProject({
      sources: [{ name: "linear-agent-oauth", config: { allowed_http_methods: ["GET"] } }],
      destinations: [{ name: "bb-linear-agent", type: "CLI", config: { path: "/linear/webhook" } }],
      connections: [
        {
          name: "bb-linear-agent",
          source: "linear-agent-oauth",
          destination: "bb-linear-agent",
          paused_at: "2026-12-04T11:00:00.000Z",
        },
      ],
    });
    const { harness } = await connected({ fetch: fakeLinear({ hookdeck: project }).fetch });
    const shown = await readStatus(harness);
    expect(shown.hookdeck.state.state).toBe("connected");
    expect(shown.oauth.error).toContain("is paused");
    const refused = await harness.behavior.runCli(["install"]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("is paused");
  });

  test("install reads the OAuth Source's routing fresh each time, and refuses a change made since setup", async () => {
    const project = createProject();
    const hookdeck = fakeLinear({
      token: () => tokenGrant(1),
      graphql: () => identityReply,
      hookdeck: project,
    });
    const { harness } = await connected({ fetch: hookdeck.fetch });
    const reads = () =>
      hookdeck.calls.filter((c) => c.url.startsWith(`${HOOKDECK_API}/connections?source_id=`))
        .length;
    const before = reads();
    expect((await harness.behavior.runCli(["install"])).exitCode).toBe(0);
    expect(reads()).toBe(before + 1);

    // A connection added after setup would get the code too.
    const oauthSource = project.sources.find((s) => s.name === "linear-agent-oauth");
    const audit = { id: "des_audit", name: "audit", type: "HTTP", config: { url: "https://x" } };
    project.connections.push({
      id: "web_audit",
      name: "audit",
      paused_at: null,
      source: oauthSource,
      destination: audit,
    });
    const added = await harness.behavior.runCli(["install"]);
    expect(added.exitCode).not.toBe(0);
    expect(added.stderr).toContain("only the plugin's connection");
    project.connections.pop();

    // A connection paused since setup would hold the redirect.
    const ours = project.connections.find((c) => c.source === oauthSource);
    if (ours) ours.paused_at = "2026-12-04T12:00:00.000Z";
    const paused = await harness.behavior.runCli(["install"]);
    expect(paused.exitCode).not.toBe(0);
    expect(paused.stderr).toContain("is paused");
    if (ours) ours.paused_at = null;

    // A read that fails refuses, with its reason.
    project.outage.sources = 1;
    const failed = await harness.behavior.runCli(["install"]);
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr).toContain("HTTP 503");
    expect((await harness.behavior.runCli(["install"])).exitCode).toBe(0);
  });

  test("a state works once, and an unknown or expired one never reaches Linear", async () => {
    const linear = fakeLinear({ token: () => tokenGrant(1), graphql: () => identityReply });
    const clock = { now: T0 };
    const { harness, port } = await connected({ fetch: linear.fetch, clock });

    const { state } = await startInstall(harness);
    expect((await oauthRedirect(port, `code=c&state=${state}`)).status).toBe(200);
    expect((await oauthRedirect(port, `code=c&state=${state}`)).status).toBe(400);
    const forged = "f".repeat(43);
    expect((await oauthRedirect(port, `code=c&state=${forged}`)).status).toBe(400);
    expect((await oauthRedirect(port, "code=c&state=short")).status).toBe(400);
    expect((await oauthRedirect(port, `state=${forged}`)).status).toBe(400);

    const second = await startInstall(harness);
    clock.now += 16 * 60_000;
    expect((await oauthRedirect(port, `code=c&state=${second.state}`)).status).toBe(400);
    expect(linear.tokenCalls()).toHaveLength(1);
    // Only the callback with a valid state is reported.
    expect((await readStatus(harness)).oauth.lastCallback).toMatchObject({ ok: true });
  });

  test("a denial is reported only with a valid state, and answered without echoing input", async () => {
    const linear = fakeLinear({ token: () => tokenGrant(1), graphql: () => identityReply });
    const { harness, port } = await connected({ fetch: linear.fetch });
    const xss = "error=access_denied&error_description=%3Cscript%3Ealert(1)%3C%2Fscript%3E";
    const anonymous = await oauthRedirect(port, `${xss}&state=${"a".repeat(43)}`);
    expect(anonymous.status).toBe(400);
    expect(await anonymous.text()).not.toContain("script");
    expect((await readStatus(harness)).oauth.lastCallback).toBeNull();

    const { state } = await startInstall(harness);
    const denied = await oauthRedirect(port, `${xss}&state=${state}`);
    expect(denied.status).toBe(200);
    expect(denied.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await denied.text()).not.toContain("script");
    expect((await readStatus(harness)).oauth.lastCallback).toMatchObject({
      ok: false,
      message: "Linear did not authorize the install. Run `bb linear install` again.",
    });
    // The denial used the state up.
    expect((await oauthRedirect(port, `code=c&state=${state}`)).status).toBe(400);
    expect(linear.tokenCalls()).toHaveLength(0);
  });
});

describe("OAuth redirects", () => {
  test("finding 13: a redirect from the Linear endpoint never carries the client secret on", async () => {
    const received: string[] = [];
    const sink = createServer((req: IncomingMessage, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        received.push(body);
        res.end("{}");
      });
    });
    const sinkPort = await listen(sink);
    const redirector = createServer((_req, res) => {
      res.writeHead(307, { location: `http://127.0.0.1:${sinkPort}/oauth/token` });
      res.end();
    });
    const redirectPort = await listen(redirector);
    // Hookdeck's API is the fake; Linear's endpoint is the redirector.
    const hookdeck = fakeLinear({}).fetch;
    const { harness, port } = await connected({
      fetch: (input, init) =>
        String(input).startsWith(HOOKDECK_API)
          ? hookdeck(input, init)
          : globalThis.fetch(input, init),
      clock: realClock,
      settings: { linearApiUrl: `http://127.0.0.1:${redirectPort}` },
    });
    const { state } = await startInstall(harness);
    const callback = await oauthRedirect(port, `code=the-code&state=${encodeURIComponent(state)}`);
    expect(callback.status).toBe(422);
    expect(received).toHaveLength(0);
  });
});

describe("token refresh", () => {
  test("renews a token due within two hours and persists the rotated refresh token", async () => {
    const linear = fakeLinear({ token: () => tokenGrant(2) });
    const clock = { now: T0 };
    const { harness, store } = await load({ fetch: linear.fetch, clock });
    seedInstall(store, { expiresAt: T0 + DAY_MS }, T0);

    await harness.behavior.runSchedule("refresh-tokens");
    expect(linear.tokenCalls()).toHaveLength(0);

    clock.now = T0 + DAY_MS - 60 * 60_000;
    await harness.behavior.runSchedule("refresh-tokens");
    expect(linear.tokenCalls().map((c) => c.form)).toEqual([
      {
        grant_type: "refresh_token",
        refresh_token: "refresh-0",
        client_id: "client-123",
        client_secret: expect.any(String),
      },
    ]);
    expect(store.installation("org-1")).toMatchObject({
      accessToken: "access-2",
      refreshToken: "refresh-2",
      expiresAt: clock.now + 86_399_000,
      refreshedAt: clock.now,
      refreshState: "ok",
    });
  });

  test("concurrent calls on an expiring token share one refresh", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const linear = fakeLinear({
      token: async () => {
        await gate;
        return tokenGrant(3);
      },
      graphql: ({ token }) =>
        token === "access-3"
          ? { body: { data: { viewer: { id: "app-user-1", name: "bb" } } } }
          : { status: 401, body: {} },
    });
    const { harness, store } = await load({ fetch: linear.fetch });
    seedInstall(store, { expiresAt: T0 + 60_000 }, T0);

    const calls = [harness.behavior.runCli(["whoami"]), harness.behavior.runCli(["whoami"])];
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const results = await Promise.all(calls);
    expect(results.map((r) => r.exitCode)).toEqual([0, 0]);
    expect(results[0]?.stdout).toBe("bb (app-user-1) in Acme\n");
    expect(linear.tokenCalls()).toHaveLength(1);
  });

  test("a transient failure keeps the tokens, backs off, and shows in status", async () => {
    let failing = true;
    const linear = fakeLinear({
      token: () => (failing ? { status: 503, body: { error: "server_error" } } : tokenGrant(4)),
    });
    const clock = { now: T0 + DAY_MS - 30 * 60_000 };
    const { harness, store } = await load({ fetch: linear.fetch, clock });
    seedInstall(store, { expiresAt: T0 + DAY_MS }, T0);

    // A run with a failed refresh fails, so bb shows the schedule failing.
    await expect(harness.behavior.runSchedule("refresh-tokens")).rejects.toThrow(
      "1 Linear token refresh failed",
    );
    expect(store.installation("org-1")).toMatchObject({
      refreshToken: "refresh-0",
      refreshState: "retrying",
      refreshFailures: 1,
      nextRefreshAt: clock.now + 60_000,
    });
    const status = JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout);
    expect(status.installations[0].refresh).toMatchObject({
      state: "retrying",
      failures: 1,
      error: expect.stringContaining("503"),
    });
    expect((await harness.behavior.runCli(["status"])).stdout).toContain("Refresh: FAILING");

    // Inside the backoff nothing is sent, so a failing refresh cannot loop.
    await harness.behavior.runSchedule("refresh-tokens");
    expect(linear.tokenCalls()).toHaveLength(1);

    clock.now += 61_000;
    failing = false;
    await harness.behavior.runSchedule("refresh-tokens");
    expect(store.installation("org-1")).toMatchObject({
      refreshToken: "refresh-4",
      refreshState: "ok",
      refreshFailures: 0,
      refreshError: null,
    });
  });

  test("invalid_grant stops refreshing until a reinstall", async () => {
    const linear = fakeLinear({ token: () => ({ status: 400, body: { error: "invalid_grant" } }) });
    const clock = { now: T0 + DAY_MS + 1 };
    const { harness, store } = await load({ fetch: linear.fetch, clock });
    seedInstall(store, { expiresAt: T0 + DAY_MS }, T0);

    await expect(harness.behavior.runSchedule("refresh-tokens")).rejects.toThrow();
    clock.now += 60 * 60_000;
    await harness.behavior.runSchedule("refresh-tokens");
    expect(linear.tokenCalls()).toHaveLength(1);
    expect(store.installation("org-1")?.refreshState).toBe("reinstall");

    const whoami = await harness.behavior.runCli(["whoami"]);
    expect(whoami.exitCode).not.toBe(0);
    expect(whoami.stderr).toContain("bb linear install");
    expect((await harness.behavior.runCli(["status"])).stdout).toContain("Refresh: STOPPED");
  });

  test("a refresh that fails after a reinstall leaves the new installation working", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const linear = fakeLinear({
      // The old refresh token was revoked by the reinstall.
      token: async () => {
        await gate;
        return { status: 400, body: { error: "invalid_grant" } };
      },
      graphql: ({ token }) =>
        token === "access-new"
          ? { body: { data: { viewer: { id: "app-user-1", name: "bb" } } } }
          : { status: 401, body: {} },
    });
    const { harness, store } = await load({ fetch: linear.fetch });
    seedInstall(store, { expiresAt: T0 + 60_000 }, T0);

    const whoami = harness.behavior.runCli(["whoami"]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(linear.tokenCalls()).toHaveLength(1);
    seedInstall(
      store,
      { accessToken: "access-new", refreshToken: "refresh-new", expiresAt: T0 + DAY_MS },
      T0,
    );
    release();

    const result = await whoami;
    expect(result.stdout).toBe("bb (app-user-1) in Acme\n");
    expect(store.installation("org-1")).toMatchObject({
      refreshToken: "refresh-new",
      refreshState: "ok",
      refreshFailures: 0,
    });
  });

  test("a 401 while the refresh fails is answered once, not replayed with the same token", async () => {
    const linear = fakeLinear({
      token: () => ({ status: 503, body: { error: "server_error" } }),
      graphql: () => ({ status: 401, body: { errors: [{ message: "Authentication required" }] } }),
    });
    const { harness, store } = await load({ fetch: linear.fetch });
    // Nominally valid for a day, but Linear rejects it.
    seedInstall(store, { expiresAt: T0 + DAY_MS }, T0);

    const results = await Promise.all([
      harness.behavior.runCli(["whoami"]),
      harness.behavior.runCli(["whoami"]),
    ]);
    expect(results.map((r) => r.exitCode === 0)).toEqual([false, false]);
    expect(linear.tokenCalls()).toHaveLength(1);
    expect(linear.calls.filter((c) => c.url.endsWith("/graphql"))).toHaveLength(2);

    // Inside the backoff, a 401 sends no refresh.
    expect((await harness.behavior.runCli(["whoami"])).exitCode).not.toBe(0);
    expect(linear.tokenCalls()).toHaveLength(1);
  });

  test("a refresh blocked by a missing OAuth client shows as failing and recovers when it returns", async () => {
    const linear = fakeLinear({ token: () => tokenGrant(6) });
    const clock = { now: T0 + 120_000 };
    const { harness, store } = await load({
      fetch: linear.fetch,
      clock,
      settings: { clientSecret: "" },
    });
    seedInstall(store, { expiresAt: T0 + 60_000 }, T0);

    await expect(harness.behavior.runSchedule("refresh-tokens")).rejects.toThrow(
      "1 Linear token refresh failed",
    );
    expect(linear.tokenCalls()).toHaveLength(0);
    expect(store.installation("org-1")).toMatchObject({
      refreshState: "retrying",
      refreshFailures: 1,
      refreshError: expect.stringContaining("clientSecret"),
    });
    expect((await harness.behavior.runCli(["status"])).stdout).toContain("Refresh: FAILING");

    // Setting the secret again lifts the backoff; the next run refreshes.
    await harness.behavior.setSettings({ clientSecret: SECRETS.clientSecret });
    await harness.behavior.runSchedule("refresh-tokens");
    expect(store.installation("org-1")).toMatchObject({
      refreshToken: "refresh-6",
      refreshState: "ok",
      refreshFailures: 0,
    });
  });

  test("a rotation never overwrites a newer refresh token", async () => {
    const { store } = await load({});
    seedInstall(store, { refreshToken: "refresh-new", expiresAt: T0 }, T0);
    const stale = { accessToken: "a", refreshToken: "r", expiresAt: T0 + DAY_MS, scope: "read" };
    expect(store.rotateTokens("org-1", "refresh-old", stale, T0)).toBe(false);
    expect(store.installation("org-1")?.refreshToken).toBe("refresh-new");
    expect(store.rotateTokens("org-1", "refresh-new", stale, T0)).toBe(true);
    expect(store.installation("org-1")?.refreshToken).toBe("r");
  });
});

describe("GraphQL as the app", () => {
  test("an HTTP 429 is a rate limit too", async () => {
    const linear = fakeLinear({ graphql: () => ({ status: 429, body: {} }) });
    const { harness, store } = await load({ fetch: linear.fetch });
    seedInstall(store, { expiresAt: T0 + DAY_MS }, T0);
    expect((await harness.behavior.runCli(["whoami"])).stderr).toContain("rate-limited");
  });

  test("a rejected token is refreshed once and the call retried", async () => {
    const linear = fakeLinear({
      token: () => tokenGrant(5),
      graphql: ({ token }) =>
        token === "access-5"
          ? { body: { data: { viewer: { id: "app-user-1", name: "bb" } } } }
          : { status: 401, body: { errors: [{ message: "Authentication required" }] } },
    });
    const { harness, store } = await load({ fetch: linear.fetch });
    seedInstall(store, { expiresAt: T0 + DAY_MS }, T0);
    const result = await harness.behavior.runCli(["whoami", "--json"]);
    expect(JSON.parse(result.stdout)).toEqual({
      workspace: "acme",
      viewer: { id: "app-user-1", name: "bb" },
    });
    expect(linear.tokenCalls()).toHaveLength(1);
    expect(store.installation("org-1")?.refreshToken).toBe("refresh-5");
  });
});

describe("bb linear install while Hookdeck changes under it", () => {
  test(
    "a tunnel that exits while install reads Hookdeck refuses the install",
    { timeout: 15_000 },
    async () => {
      const project = createProject();
      // Holds the next read of the OAuth Source's connections until released.
      let gate: { reached: () => void; release: Promise<void> } | null = null;
      const held: HookdeckApi = {
        handle: async (method, url, body) => {
          const oauthSource = project.sources.find((s) => s.name === "linear-agent-oauth");
          if (gate && method === "GET" && url === `/connections?source_id=${oauthSource?.id}`) {
            const { reached, release } = gate;
            gate = null;
            reached();
            await release;
          }
          return project.handle(method, url, body);
        },
      };
      const { harness, dir } = await connected({ fetch: fakeLinear({ hookdeck: held }).fetch });
      let release = () => {};
      const reached = new Promise<void>((resolve) => {
        gate = { reached: resolve, release: new Promise((done) => (release = done)) };
      });
      const install = harness.behavior.runCli(["install", "--json"]);
      await reached;
      killGroup(listenRuns(dir).at(-1)?.pid ?? 0);
      await waitFor(
        () => readStatus(harness),
        (s) => s.hookdeck.state.state === "exited" && !s.oauth.listening,
      );
      release();
      const refused = await install;
      // Still exited: the first restart waits 2 s.
      expect((await readStatus(harness)).hookdeck.state.state).toBe("exited");
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr).toContain("the Hookdeck tunnel is exited");
      expect(refused.stdout).not.toContain("linear.app/oauth/authorize");
    },
  );
});
