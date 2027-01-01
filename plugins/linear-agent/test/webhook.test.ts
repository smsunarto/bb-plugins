import { dataContract } from "../src/server/data-contract.ts";
import { describe, expect, test, vi } from "vite-plus/test";
import {
  agentSessionEvent,
  DAY_MS,
  fakeLinear,
  loadPlugin,
  readStatusJson as status,
  registerCleanups,
  SECRETS,
  seedInstall,
  sign,
  T0,
  waitFor,
} from "./fixtures.ts";

const disposers = registerCleanups();

async function listening(options: Parameters<typeof loadPlugin>[0] = {}) {
  const loaded = await loadPlugin(options);
  const service = loaded.harness.behavior.runService("webhook-listener");
  disposers.push(async () => {
    service.controller.abort();
    await service.done;
    await loaded.harness.lifecycle.dispose();
  });
  const port = await waitForListener(loaded.harness);
  const post = (body: string, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/linear/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", ...headers },
      body,
    });
  const deliver = (body: string, delivery: string = crypto.randomUUID()) =>
    post(body, {
      "linear-signature": sign(body),
      "linear-delivery": delivery,
      "linear-event": "AgentSessionEvent",
    });
  return { ...loaded, port, post, deliver };
}

type Harness = Awaited<ReturnType<typeof loadPlugin>>["harness"];

async function waitForListener(harness: Harness, port?: number): Promise<number> {
  const { listener } = await waitFor(
    async () => {
      const shown = await status(harness);
      if (shown.listener.state === "failed") throw new Error(shown.listener.error);
      return shown;
    },
    (s) => s.listener.state === "listening" && (port === undefined || s.listener.port === port),
    3_000,
  );
  return listener.state === "listening" ? listener.port : 0;
}

describe("webhook ingress", () => {
  test("anything but POST to the webhook path is refused", async () => {
    const { port, post, store } = await listening();
    expect((await fetch(`http://127.0.0.1:${port}/`)).status).toBe(404);
    expect((await fetch(`http://127.0.0.1:${port}/api/v1/threads`)).status).toBe(404);
    // GET is Linear's OAuth redirect (oauth.test.ts); without a state it is refused.
    expect((await fetch(`http://127.0.0.1:${port}/linear/webhook`)).status).toBe(400);
    const put = await fetch(`http://127.0.0.1:${port}/linear/webhook`, { method: "PUT" });
    expect(put.status).toBe(405);
    expect(put.headers.get("allow")).toBe("GET, POST");
    const huge = "x".repeat(1024 * 1024 + 1);
    expect(
      (await post(huge, { "linear-signature": sign(huge), "linear-delivery": "big" })).status,
    ).toBe(413);
    const notJson = "not json";
    expect(
      (await post(notJson, { "linear-signature": sign(notJson), "linear-delivery": "nj" })).status,
    ).toBe(400);
    expect(store.eventCount()).toBe(0);
  });

  test("an unset signing secret refuses every delivery instead of accepting unsigned ones", async () => {
    const { post, store } = await listening({ settings: { webhookSecret: "" } });
    const body = agentSessionEvent(T0);
    const response = await post(body, {
      "linear-signature": sign(body, ""),
      "linear-delivery": "d",
    });
    expect(response.status).toBe(503);
    expect(store.eventCount()).toBe(0);
  });

  test("a delivery reads no settings, and a rotated secret applies to the next one", async () => {
    const clock = { now: T0 };
    const { deliver, post, harness, settingsReads } = await listening({ clock });
    const before = settingsReads();
    for (let i = 0; i < 3; i += 1) {
      expect((await deliver(agentSessionEvent(T0 - i))).status).toBe(200);
    }
    expect(settingsReads()).toBe(before);

    const rotated = "SENTINEL-rotated-webhook-secret";
    await harness.behavior.setSettings({ webhookSecret: rotated });
    const body = agentSessionEvent(T0 - 10);
    const headers = (secret: string) => ({
      "linear-signature": sign(body, secret),
      "linear-delivery": crypto.randomUUID(),
    });
    expect((await post(body, headers(SECRETS.webhookSecret))).status).toBe(401);
    expect((await post(body, headers(rotated))).status).toBe(200);
  });
});

describe("secrets", () => {
  test("no secret or token reaches CLI output, the callback page, or the log", async () => {
    const tokens = { accessToken: "SENTINEL-access-token", refreshToken: "SENTINEL-refresh-token" };
    const linear = fakeLinear({
      token: (form) =>
        form.grant_type === "refresh_token"
          ? { status: 503, body: { error: "server_error", echoed: form.client_secret } }
          : {
              body: {
                access_token: tokens.accessToken,
                refresh_token: tokens.refreshToken,
                expires_in: 60,
              },
            },
      graphql: () => ({ status: 400, body: { errors: [{ message: "nope" }] } }),
    });
    const clock = { now: T0 };
    const { harness, store, deliver, post } = await listening({ fetch: linear.fetch, clock });
    // The tunnel runs too, so the Hookdeck key is in play (the fake CLI logs its env keys only).
    const tunnel = harness.behavior.runService("hookdeck-tunnel");
    disposers.push(async () => {
      tunnel.controller.abort();
      await tunnel.done;
    });
    for (let i = 0; i < 200; i += 1) {
      const shown = JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout);
      if (shown.hookdeck.state.state === "connected") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const outputs: string[] = [];
    const run = async (argv: string[]) => {
      const result = await harness.behavior.runCli(argv);
      outputs.push(result.stdout, result.stderr);
    };
    await run(["install"]);
    await run(["install", "--json"]);
    // The identity query fails, so the install fails after the token exchange.
    const state = new URL(JSON.parse(outputs[2] ?? "{}").authorizeUrl).searchParams.get("state");
    const { listener } = await status(harness);
    const port = listener.state === "listening" ? listener.port : 0;
    const failed = await fetch(`http://127.0.0.1:${port}/linear/webhook?code=c&state=${state}`);
    expect(failed.status).toBe(422);
    outputs.push(await failed.text());

    seedInstall(store, { ...tokens, expiresAt: T0 + 60_000 }, T0);
    clock.now = T0 + 120_000;
    await harness.behavior.runSchedule("refresh-tokens").catch((error: Error) => {
      outputs.push(error.message);
    });
    await run(["whoami"]);
    await run(["status"]);
    await run(["status", "--json"]);
    await deliver(agentSessionEvent(T0 + 120_000));
    const body = agentSessionEvent(T0);
    const forged = await post(body, { "linear-signature": "00", "linear-delivery": "x" });
    outputs.push(await forged.text());

    const everything = [
      ...outputs,
      ...harness.inspection.logEntries.map((entry) => entry.message),
    ].join("\n");
    expect(everything).toContain("Refresh: FAILING");
    expect(everything).toContain("Hookdeck tunnel: connected");
    for (const secret of [
      SECRETS.clientSecret,
      SECRETS.webhookSecret,
      SECRETS.hookdeckApiKey,
      tokens.accessToken,
      tokens.refreshToken,
    ]) {
      expect(everything).not.toContain(secret);
    }
  });
});

describe("storage", () => {
  test("the token database, its WAL files and its directory are owner-only, new or reopened", async () => {
    const { chmodSync, statSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    const { openStore } = await import("../src/server/store.ts");
    const umask = process.umask(0o022);
    try {
      const { bb, harness, store } = await loadPlugin({});
      disposers.push(() => harness.lifecycle.dispose());
      seedInstall(store, { expiresAt: T0 + 60_000 }, T0);
      const file = bb.storage.database().name;
      const mode = (path: string) => statSync(path).mode & 0o777;
      const paths = [file, `${file}-wal`, `${file}-shm`];
      expect(mode(dirname(file))).toBe(0o700);
      for (const path of paths) expect([path, mode(path)]).toEqual([path, 0o600]);

      // A store opened over files an earlier version left world-readable fixes them.
      chmodSync(dirname(file), 0o755);
      for (const path of paths) chmodSync(path, 0o644);
      openStore(bb.storage);
      expect(mode(dirname(file))).toBe(0o700);
      for (const path of paths) expect([path, mode(path)]).toEqual([path, 0o600]);
    } finally {
      process.umask(umask);
    }
  });
});

test("plugin-only subscription coalesces verified events, tolerates a failed subscriber and ignores replays", async () => {
  const received: unknown[] = [];
  let release!: () => void;
  const slow = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { deliver, post, harness, store } = await listening({
    sdk: {
      plugins: {
        callRpc: async (args: unknown) => {
          received.push(args);
          if (received.length === 1) await slow;
          throw new Error("subscriber unloaded");
        },
      },
    } as never,
    fetch: async () => Response.json({ data: { organization: { id: "org-1" } } }),
  });
  seedInstall(store, { expiresAt: T0 + DAY_MS }, T0);
  const subscribe = (pluginId: string) =>
    harness.behavior.callRpc(
      "dataSubscribe",
      { organizationId: "org-1" },
      { experimental_caller: { kind: "plugin", pluginId } },
    );
  const subscribed = dataContract.dataSubscribe.output.parse(await subscribe("consumer"));
  if (!subscribed.ok) throw new Error(subscribed.code);
  const { feedEpoch } = subscribed.value;
  expect(subscribed).toEqual({ ok: true, value: { feedEpoch: expect.any(String) } });
  expect(await subscribe("consumer")).toEqual(subscribed);
  const event = (type: string, data: object, action = "create") =>
    JSON.stringify({ organizationId: "org-1", webhookTimestamp: T0, type, data, action });
  const issue = event("Issue", { id: "i", teamId: "t" });
  expect((await post(issue, { "linear-signature": "bad", "linear-delivery": "1" })).status).toBe(
    401,
  );
  // This is one burst, even when the local HTTP requests take longer than
  // the feed's 50 ms window on a busy runner. Keep the real listener and IO.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    for (const [n, s] of [
      issue,
      event("Issue", { id: "i", teamId: "t" }, "update"),
      event("Comment", { id: "c", issue: { id: "i", teamId: "t" } }),
      event("Attachment", { id: "a", issueId: "i" }),
      event("IssueLabel", { id: "l" }),
    ].entries())
      expect((await deliver(s, String(n + 1))).status).toBe(200);
    expect(received).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(50);
  } finally {
    vi.useRealTimers();
  }
  await vi.waitFor(() => expect(received).toHaveLength(1));
  expect(received[0]).toMatchObject({
    pluginId: "consumer",
    method: "linearDataChanged",
    input: {
      seq: 1,
      feedEpoch,
      changes: [
        { organizationId: "org-1", entity: "Issue", id: "i", teamId: "t" },
        { entity: "Comment", id: "c", issueId: "i", teamId: "t" },
        { entity: "Attachment", id: "a", issueId: "i", teamId: null },
        { entity: "IssueLabel", id: "l", teamId: null, issueId: null },
      ],
    },
  });
  expect(await subscribe("consumer")).toEqual(subscribed);
  expect(await subscribe("late")).toEqual(subscribed);
  expect((await deliver(event("Issue", { id: "duplicate" }), "1")).status).toBe(200);
  expect((await deliver(event("Issue", { id: "other", teamId: "t" }), "6")).status).toBe(200);
  // A slow consumer blocks its next sequence only. The late subscriber
  // confirms the second batch flushed before we release the first RPC.
  await vi.waitFor(() =>
    expect(received[1]).toMatchObject({ pluginId: "late", input: { seq: 1 } }),
  );
  expect(received).toHaveLength(2);
  release();
  await vi.waitFor(() => expect(received).toHaveLength(3));
  for (const [pluginId, seq] of [
    ["late", 1],
    ["consumer", 2],
  ] as const)
    expect(received).toContainEqual(
      expect.objectContaining({
        pluginId,
        method: "linearDataChanged",
        input: expect.objectContaining({
          feedEpoch,
          seq,
          changes: [expect.objectContaining({ id: "other" })],
        }),
      }),
    );
});
