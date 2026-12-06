/**
 * One test per finding of BBP-299's final review (BBP-301), named
 * "r3 finding N". The lanes run step by step on a fake clock, so each test
 * reaches its back-off deadlines at once. Each asserts the behaviour the
 * finding asked for, so it fails on b5e53e4 on its own assertion.
 */
import { Effect } from "effect";
import { afterEach, describe, expect, test } from "vitest";
import { issueStart } from "../src/server/agent-api.ts";
import { replayMissed } from "../src/server/hookdeck-replay.ts";
import { Linear } from "../src/server/linear.ts";
import { threadMirror } from "../src/server/mirror.ts";
import { sessionWorker } from "../src/server/sessions.ts";
import {
  agentLinear,
  commandEvents,
  type LinearScript,
  startPlugin,
  status,
  threadSdk,
  threadWorld,
  turnEvents,
  waitFor,
} from "./session-fixtures.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

/**
 * A plugin with one session `s` whose thread `th` runs, and its lanes to step
 * by hand on a clock that only moves when a test moves it.
 */
async function lanes(script: LinearScript = {}, world = threadWorld()) {
  const linear = agentLinear(script);
  const started = await startPlugin({ services: false, linear, world });
  cleanups.push(started.stop);
  let t = Date.now();
  const now = () => t;
  const { store } = started.loaded;
  store.insertSession(
    {
      sessionId: "s",
      organizationId: "org-1",
      eventSeq: 1,
      webhookTimestamp: t,
      sessionUrl: null,
      issueId: "issue-1",
      issueIdentifier: "ENG-42",
      issueTitle: null,
      teamKey: "ENG",
    },
    t,
  );
  store.patchSession(
    "s",
    {
      state: "running",
      threadId: "th",
      environmentId: "env",
      threadUrl: "http://bb/threads/th",
      ackDueAt: null,
      ackAt: t,
      linksSet: true,
      issueRead: true,
      issueChecked: true,
    },
    t,
  );
  const layer = Linear.layer({ store, now, fetch: linear.fetch } as never);
  const mirror = (sdk = threadSdk(world)) =>
    threadMirror({ store, now, sdk: sdk as never, secrets: () => [] });
  return {
    started,
    linear,
    store,
    world,
    now,
    row: () => store.session("s")!,
    advance: (ms: number) => (t += ms),
    /** Moves the clock to `at` when it is later. */
    to: (at: number | null) => {
      if (at !== null) t = Math.max(t, at);
    },
    mirror,
    worker: sessionWorker({ store, now, secrets: () => [], settings: () => ({}) } as never),
    run: <A, E>(effect: Effect.Effect<A, E, Linear>) =>
      Effect.runPromise(effect.pipe(Effect.provide(layer)) as Effect.Effect<A, never>),
  };
}

const createdIds = (linear: ReturnType<typeof agentLinear>) =>
  linear.opsNamed("AgentActivityCreate").length;

describe("BBP-299 final review (BBP-301)", () => {
  test("r3 finding 1: with one token left, an accepted acknowledgement is found by its lookup", async () => {
    const x = await lanes({ fail: { AgentActivityCreate: ["lost"] } });
    x.store.patchSession("s", { state: "new", ackAt: null, ackDueAt: x.now() }, x.now());
    await x.run(
      Effect.gen(function* () {
        // 29 reads leave one of the 30 tokens.
        for (let i = 0; i < 29; i += 1) yield* issueStart("org-1", "issue-1");
        for (let i = 0; i < 40 && x.row().ackAt === null; i += 1) {
          yield* x.worker.ack(x.row());
          x.to(x.row().ackDueAt);
        }
      }),
    );
    expect(x.row().ackAt).not.toBeNull();
    expect(x.linear.opsNamed("AgentActivity").length).toBeGreaterThan(0);
    expect(createdIds(x.linear)).toBeLessThan(5);
  });

  test("r3 finding 2: a refused final stays pending and posts once access returns", async () => {
    const x = await lanes({ fail: { AgentActivityCreate: [{ status: 403 }] } });
    x.world.events.set("th", turnEvents(1, [], "finished"));
    const mirror = x.mirror();
    await x.run(mirror.step(x.row()));
    expect(x.row().finalKey).not.toBeNull();
    expect(x.row().error ?? "").toMatch(/403|refused/i);
    const [shown] = (await status(x.started.loaded.harness)).sessions.list;
    expect(shown?.pending).toEqual(["response"]);
    for (let i = 0; i < 5 && x.linear.of("s").length === 0; i += 1) {
      x.to(x.row().mirrorDueAt);
      await x.run(mirror.step(x.row()));
    }
    expect(x.linear.of("s").map((a) => a.content.body)).toEqual(["finished"]);
    expect(x.row().finalKey).toBeNull();
  });

  test("r3 finding 2: a refused issue move stays pending and moves the issue once allowed", async () => {
    const x = await lanes({ fail: { IssueMove: ["success-false"] } });
    x.store.patchSession("s", { issueChecked: false, startDueAt: x.now() }, x.now());
    await x.run(x.worker.start(x.row()));
    expect(x.row()).toMatchObject({ issueChecked: false });
    expect(x.row().startDueAt).not.toBeNull();
    expect(x.row().error ?? "").toMatch(/moving the issue/);
    x.to(x.row().startDueAt);
    await x.run(x.worker.start(x.row()));
    expect(x.linear.issue.stateType).toBe("started");
    expect(x.row()).toMatchObject({ issueChecked: true, startDueAt: null, error: null });
  });

  test("r3 finding 2: a refused thread link stays pending and is linked once allowed", async () => {
    const x = await lanes({ fail: { AgentSessionUpdate: [{ status: 403 }] } });
    x.store.patchSession("s", { linksSet: false, startDueAt: x.now() }, x.now());
    await x.run(x.worker.start(x.row()));
    expect(x.row().linksSet).toBe(false);
    expect(x.row().startDueAt).not.toBeNull();
    x.to(x.row().startDueAt);
    await x.run(x.worker.start(x.row()));
    expect(x.linear.opsNamed("AgentSessionUpdate")).toHaveLength(2);
    expect(x.row()).toMatchObject({ linksSet: true, startDueAt: null, error: null });
  });

  test("r3 finding 2: a refused acknowledgement stays pending instead of failing the session", async () => {
    const x = await lanes({ fail: { AgentActivityCreate: [{ status: 403 }] } });
    x.store.patchSession("s", { state: "new", ackAt: null, ackDueAt: x.now() }, x.now());
    await x.run(x.worker.ack(x.row()));
    expect(x.row()).toMatchObject({ state: "new", ackAt: null });
    x.to(x.row().ackDueAt);
    await x.run(x.worker.ack(x.row()));
    expect(x.row().ackAt).not.toBeNull();
    expect(x.row().error).toBeNull();
  });

  test("r3 finding 2: a failed session keeps the reason it ended while its error is refused", async () => {
    const x = await lanes({ fail: { AgentActivityCreate: [{ status: 403 }] } });
    x.store.endSession(
      "s",
      "failed",
      { key: "end", body: JSON.stringify({ type: "error", body: "no project" }) },
      "no project",
      x.now(),
    );
    const mirror = x.mirror();
    await x.run(mirror.step(x.row()));
    expect(x.row()).toMatchObject({ finalKey: "end", error: "no project" });
    x.to(x.row().mirrorDueAt);
    await x.run(mirror.step(x.row()));
    expect(x.linear.of("s").map((a) => a.content.body)).toEqual(["no project"]);
    expect(x.row()).toMatchObject({ finalKey: null, error: "no project" });
  });

  test("r3 finding 2: a start retries a refused final at once, not at its back-off time", async () => {
    const x = await lanes();
    x.store.pumpPage(
      "s",
      {
        cursorSeq: 5,
        turnId: "root",
        turnState: "done",
        turnMessage: null,
        final: { key: "turn:5", body: JSON.stringify({ type: "response", body: "done" }) },
        clearFailed: false,
      },
      x.now(),
    );
    x.store.patchSession("s", { finalDueAt: x.now() + 3_600_000 }, x.now());
    x.store.wakeOnStart(x.now());
    expect(x.row()).toMatchObject({ finalDueAt: x.now(), mirrorDueAt: x.now() });
    await x.run(x.mirror().step(x.row()));
    expect(x.linear.of("s").map((a) => a.content.body)).toEqual(["done"]);
  });

  test("r3 finding 2: a session that owes Linear a write is listed before newer ones", async () => {
    const x = await lanes();
    x.store.patchSession("s", { prUrl: "https://github.com/acme/x/pull/1" }, x.now());
    x.store.recordActivity("s", "response", x.now());
    for (let i = 0; i < 12; i += 1) {
      x.store.insertSession(
        {
          sessionId: `n${i}`,
          organizationId: "org-1",
          eventSeq: 2 + i,
          webhookTimestamp: x.now(),
          sessionUrl: null,
          issueId: null,
          issueIdentifier: null,
          issueTitle: null,
          teamKey: null,
        },
        x.now() + 1 + i,
      );
      x.store.patchSession(
        `n${i}`,
        { state: "ended", ackAt: x.now(), linksSet: true, issueChecked: true },
        x.now() + 1 + i,
      );
    }
    const { list } = (await status(x.started.loaded.harness)).sessions;
    expect(list[0]).toMatchObject({ sessionId: "s", pending: ["pull request link"] });
  });

  test("r3 finding 3: an archived thread whose history fails five times still posts its final", async () => {
    const world = threadWorld();
    world.archived.add("th");
    world.events.set("th", turnEvents(1, [], "finished"));
    world.failEventReads.set("th", 5);
    const x = await lanes({}, world);
    x.store.wakeOnStart(x.now());
    const mirror = x.mirror();
    for (let i = 0; i < 10 && x.row().mirrorDueAt !== null; i += 1) {
      x.to(x.row().mirrorDueAt);
      await x.run(mirror.step(x.row()));
    }
    expect(x.linear.of("s").map((a) => a.content.body)).toEqual(["finished"]);
    expect(x.row().state).toBe("ended");
  });

  test("r3 finding 3: a deleted thread whose history cannot be read ends its session", async () => {
    const world = threadWorld();
    world.archived.add("th");
    world.failEventReads.set("th", 1);
    const x = await lanes({}, world);
    x.store.wakeOnStart(x.now());
    const sdk = threadSdk(world);
    const get = sdk.threads.get;
    sdk.threads.get = async (args) => ({ ...(await get(args)), deletedAt: x.now() });
    await x.run(x.mirror(sdk).step(x.row()));
    expect(x.row()).toMatchObject({ state: "ended", mirrorDueAt: null });
    expect(x.linear.of("s")).toEqual([]);
  });

  test("r3 finding 4: an expired Hookdeck request does not hold up the others", async () => {
    const x = await lanes();
    const at = x.now();
    x.store.recordReplay("old", "gave-up", 3, null, at - 800_000_000);
    x.store.recordReplay("recover", "gave-up", 3, null, at - 1_000);
    let retried = 0;
    const fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/old/")) return new Response(null, { status: 404 });
      if (url.includes("/recover/ignored_events")) {
        return Response.json({ models: [{ webhook_id: "c", cause: "CLI_DISCONNECTED" }] });
      }
      if (url.includes("/recover/retry")) {
        retried += 1;
        return Response.json({ events: [{ webhook_id: "c" }] });
      }
      return Response.json({ models: [] });
    }) as typeof globalThis.fetch;
    const result = await replayMissed(
      { store: x.store, now: x.now, fetch, horizonMs: 604_800_000 },
      { sourceId: "s", connectionId: "c", apiKey: "test", connectedAt: at },
      new AbortController().signal,
    );
    expect(retried).toBe(1);
    expect(result.retried).toBe(1);
    expect(x.store.replayRecord("old")?.outcome).toBe("expired");
  });

  test("r3 finding 5: a stored final posts while bb cannot describe its thread", async () => {
    const x = await lanes();
    x.store.pumpPage(
      "s",
      {
        cursorSeq: 5,
        turnId: "root",
        turnState: "done",
        turnMessage: null,
        final: { key: "turn:5", body: JSON.stringify({ type: "response", body: "done" }) },
        clearFailed: false,
      },
      x.now(),
    );
    x.store.wakeOnStart(x.now());
    const sdk = threadSdk(x.world);
    sdk.threads.get = async () => {
      throw new Error("thread metadata unavailable");
    };
    await x.run(x.mirror(sdk).step(x.row()));
    expect(x.linear.of("s").map((a) => a.content.body)).toEqual(["done"]);
  });

  test("r3 finding 6: a discovered pull request is linked even after the lookup stops reporting it", async () => {
    const x = await lanes({ fail: { AgentSessionUpdate: [{ status: 503 }] } });
    x.world.prs.set("env", { number: 1, url: "https://github.com/acme/x/pull/1" });
    const mirror = x.mirror();
    await x.run(mirror.pullRequests);
    x.world.prs.delete("env");
    x.advance(60_000);
    await x.run(mirror.pullRequests);
    expect(x.linear.opsNamed("AgentSessionUpdate")).toHaveLength(2);
    expect(x.row().prUrl).toBe("https://github.com/acme/x/pull/1");
  });

  test("r3 finding 7: a reconnect recovers every deferred delivery, past the first hundred", async () => {
    const x = await lanes();
    const at = x.now();
    for (let i = 0; i < 101; i += 1)
      x.store.recordReplay(`req_${i}`, "gave-up", 3, null, at - 1_000);
    const fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("ignored_events")) {
        return Response.json({ models: [{ webhook_id: "conn", cause: "CLI_DISCONNECTED" }] });
      }
      if (url.includes("/retry")) return Response.json({ events: [{ webhook_id: "conn" }] });
      return Response.json({ models: [] });
    }) as typeof globalThis.fetch;
    const deps = { store: x.store, now: x.now, fetch, horizonMs: 3_600_000 };
    const target = { apiKey: "x", sourceId: "src", connectionId: "conn", connectedAt: at };
    const first = await replayMissed(deps, target, new AbortController().signal);
    expect(first.more).toBe(true);
    const second = await replayMissed(deps, target, new AbortController().signal);
    expect(first.retried + second.retried).toBe(101);
    expect(second).toMatchObject({ gaveUp: 0, more: false });
  });

  test("r3 finding 8: catching up after a restart posts no step from history, only what comes after", async () => {
    const x = await lanes();
    x.world.events.set("th", [
      { seq: 1, type: "turn/started", data: {} },
      ...commandEvents(2, "git status"),
    ]);
    x.store.wakeOnStart(x.now());
    const mirror = x.mirror();
    await x.run(mirror.step(x.row()));
    expect(x.linear.of("s")).toEqual([]);
    // Caught up: a step that happens now streams.
    x.world.events.set("th", [
      { seq: 1, type: "turn/started", data: {} },
      ...commandEvents(2, "git status"),
      ...commandEvents(4, "bun test"),
    ]);
    x.store.notePump("s", x.now());
    await x.run(mirror.step(x.row()));
    expect(x.linear.of("s").map((a) => a.content.parameter)).toEqual(["bun test"]);
  });
});

describe("BBP-301 review round 2", () => {
  /** Refuses the first link or move, then archives the thread while the start lane backs off. */
  const archivedDuringBackoff = async (script: LinearScript, owed: "linksSet" | "issueChecked") => {
    const x = await lanes(script);
    x.store.patchSession("s", { [owed]: false, startDueAt: x.now() }, x.now());
    await x.run(x.worker.start(x.row()));
    expect(x.row()[owed]).toBe(false);
    x.world.archived.add("th");
    const mirror = x.mirror();
    mirror.onGone(x.row());
    await x.run(mirror.step(x.row()));
    expect(x.row().state).toBe("ended");
    const [shown] = (await status(x.started.loaded.harness)).sessions.list;
    expect(shown?.pending).toEqual([owed === "linksSet" ? "thread link" : "issue move"]);
    x.to(x.row().startDueAt);
    await x.run(x.worker.start(x.row()));
    return x;
  };

  test("r3b finding 1: a refused thread link is still made after the thread is archived", async () => {
    const x = await archivedDuringBackoff(
      { fail: { AgentSessionUpdate: [{ status: 403 }] } },
      "linksSet",
    );
    expect(x.linear.opsNamed("AgentSessionUpdate")).toHaveLength(2);
    expect(x.row()).toMatchObject({ linksSet: true, startDueAt: null, error: null });
  });

  test("r3b finding 1: a refused issue move is still made after the thread is archived", async () => {
    const x = await archivedDuringBackoff(
      { fail: { IssueMove: ["success-false"] } },
      "issueChecked",
    );
    expect(x.linear.issue.stateType).toBe("started");
    expect(x.row()).toMatchObject({ issueChecked: true, startDueAt: null, error: null });
  });

  test("r3b finding 2: a found pull request is linked however long the session sat idle", async () => {
    const x = await lanes({ fail: { AgentSessionUpdate: [{ status: 503 }] } });
    x.world.prs.set("env", { number: 1, url: "https://github.com/acme/x/pull/1" });
    const mirror = x.mirror();
    await x.run(mirror.pullRequests);
    x.advance(8 * 24 * 60 * 60_000);
    // A token refreshed meanwhile, as the refresh schedule keeps it.
    const install = x.store.installation("org-1")!;
    x.store.rotateTokens(
      "org-1",
      install.refreshToken,
      { ...install, expiresAt: x.now() + 86_400_000 },
      x.now(),
    );
    await x.run(mirror.pullRequests);
    expect(x.linear.opsNamed("AgentSessionUpdate")).toHaveLength(2);
    expect(x.row().prLinked).toBe(true);
  });

  test("r3b finding 3: a request Hookdeck fails is retried later, and the next one is not held up", async () => {
    const x = await lanes();
    const at = x.now();
    x.store.recordReplay("a", "gave-up", 3, null, at - 2_000);
    x.store.recordReplay("b", "gave-up", 3, null, at - 1_000);
    let failing = true;
    const retried: string[] = [];
    const fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (failing && url.includes("/a/ignored_events")) return new Response(null, { status: 500 });
      if (url.includes("ignored_events")) {
        return Response.json({ models: [{ webhook_id: "c", cause: "CLI_DISCONNECTED" }] });
      }
      if (url.includes("/retry")) {
        retried.push(url.includes("/a/") ? "a" : "b");
        return Response.json({ events: [{ webhook_id: "c" }] });
      }
      return Response.json({ models: [] });
    }) as typeof globalThis.fetch;
    const deps = { store: x.store, now: x.now, fetch, horizonMs: 604_800_000 };
    const target = { sourceId: "s", connectionId: "c", apiKey: "test", connectedAt: at };
    const first = await replayMissed(deps, target, new AbortController().signal);
    expect(first.error).toBeNull();
    expect(retried).toEqual(["b"]);
    expect(first.revisitAt).not.toBeNull();
    failing = false;
    x.to(first.revisitAt);
    await replayMissed(deps, target, new AbortController().signal);
    expect(retried).toEqual(["b", "a"]);
    expect(x.store.replayRecord("a")?.outcome).toBe("retried");
  });

  test("r3b finding 4: every pull request one lookup finds is recorded before the first link", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    cleanups.push(() => release());
    const x = await lanes({ fail: { AgentSessionUpdate: [{ hold: held }] } });
    x.store.insertSession(
      {
        sessionId: "s2",
        organizationId: "org-1",
        eventSeq: 2,
        webhookTimestamp: x.now(),
        sessionUrl: null,
        issueId: null,
        issueIdentifier: null,
        issueTitle: null,
        teamKey: null,
      },
      x.now(),
    );
    x.store.patchSession(
      "s2",
      { state: "running", threadId: "th2", environmentId: "env2" },
      x.now(),
    );
    x.world.prs.set("env", { number: 1, url: "https://github.com/acme/x/pull/1" });
    x.world.prs.set("env2", { number: 2, url: "https://github.com/acme/x/pull/2" });
    const pass = x.run(x.mirror().pullRequests);
    await waitFor(
      () => x.store.session("s")?.prUrl ?? x.store.session("s2")?.prUrl ?? null,
      (url) => url !== null,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The first link is still out: both URLs are already durable.
    expect([x.store.session("s")?.prUrl, x.store.session("s2")?.prUrl]).toEqual([
      "https://github.com/acme/x/pull/1",
      "https://github.com/acme/x/pull/2",
    ]);
    release();
    await pass;
  });
});
