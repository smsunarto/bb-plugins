import { afterEach, describe, expect, test } from "vitest";
import {
  DAY_MS,
  fakeLinear,
  identityReply,
  loadPlugin,
  SECRETS,
  seedInstall,
  T0,
} from "./fixtures.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (disposers.length > 0) await disposers.pop()?.();
});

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

describe("bb linear install", () => {
  test("prints an actor=app authorize URL and the callback stores the workspace's tokens", async () => {
    const linear = fakeLinear({
      token: () => tokenGrant(1),
      graphql: ({ token }) => (token === "access-1" ? identityReply : { status: 401, body: {} }),
    });
    const { harness, store } = await load({ fetch: linear.fetch });

    const printed = await harness.behavior.runCli(["install", "--json"]);
    expect(printed.exitCode).toBe(0);
    const { authorizeUrl, redirectUri } = JSON.parse(printed.stdout) as {
      authorizeUrl: string;
      redirectUri: string;
    };
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe("https://linear.app/oauth/authorize");
    expect(url.searchParams.get("actor")).toBe("app");
    expect(url.searchParams.get("scope")).toBe("read,write,app:assignable,app:mentionable");
    expect(url.searchParams.get("client_id")).toBe("client-123");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(redirectUri).toBe(
      "https://bb.example.com/api/v1/plugins/linear-agent/http/oauth/callback",
    );
    expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
    const state = url.searchParams.get("state") ?? "";
    expect(state.length).toBeGreaterThanOrEqual(43);

    const callback = await harness.behavior.fetchHttp(
      "GET",
      `/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`,
    );
    expect(callback.status).toBe(200);
    expect(await callback.text()).toContain("Acme");

    const [exchange] = linear.tokenCalls();
    expect(exchange?.form).toEqual({
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: redirectUri,
      client_id: "client-123",
      client_secret: expect.any(String),
    });
    const install = store.installation("org-1");
    expect(install).toMatchObject({
      organizationName: "Acme",
      appUserId: "app-user-1",
      accessToken: "access-1",
      refreshToken: "refresh-1",
      expiresAt: T0 + 86_399_000,
      refreshState: "ok",
    });
  });

  test("a state works once, and an unknown or expired one never reaches Linear", async () => {
    const linear = fakeLinear({ token: () => tokenGrant(1), graphql: () => identityReply });
    const clock = { now: T0 };
    const { harness } = await load({ fetch: linear.fetch, clock });

    const first = JSON.parse((await harness.behavior.runCli(["install", "--json"])).stdout);
    const state = new URL(first.authorizeUrl).searchParams.get("state");
    const ok = await harness.behavior.fetchHttp("GET", `/oauth/callback?code=c&state=${state}`);
    expect(ok.status).toBe(200);
    const replay = await harness.behavior.fetchHttp("GET", `/oauth/callback?code=c&state=${state}`);
    expect(replay.status).toBe(400);
    const forged = await harness.behavior.fetchHttp("GET", "/oauth/callback?code=c&state=forged");
    expect(forged.status).toBe(400);

    const second = JSON.parse((await harness.behavior.runCli(["install", "--json"])).stdout);
    clock.now += 16 * 60_000;
    const expired = await harness.behavior.fetchHttp(
      "GET",
      `/oauth/callback?code=c&state=${new URL(second.authorizeUrl).searchParams.get("state")}`,
    );
    expect(expired.status).toBe(400);
    expect(linear.tokenCalls()).toHaveLength(1);
  });

  test("a denied install and a reflected error_description are answered without echoing input", async () => {
    const { harness } = await load({});
    const response = await harness.behavior.fetchHttp(
      "GET",
      "/oauth/callback?error=access_denied&error_description=%3Cscript%3Ealert(1)%3C%2Fscript%3E",
    );
    expect(response.status).toBe(400);
    expect(response.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await response.text()).not.toContain("script");
  });

  test("refuses to print a URL until the OAuth client is configured", async () => {
    const { harness } = await load({ settings: { clientId: "" } });
    const result = await harness.behavior.runCli(["install"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("clientId");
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
  test("a rate limit surfaces with its retry time", async () => {
    const linear = fakeLinear({
      graphql: () => ({
        status: 400,
        headers: { "retry-after": "30" },
        body: { errors: [{ message: "Rate limit exceeded", extensions: { code: "RATELIMITED" } }] },
      }),
    });
    const { harness, store } = await load({ fetch: linear.fetch });
    seedInstall(store, { expiresAt: T0 + DAY_MS }, T0);
    const result = await harness.behavior.runCli(["whoami"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("rate-limited the request; retry in 30 s");
  });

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
