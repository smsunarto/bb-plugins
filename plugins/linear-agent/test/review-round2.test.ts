/**
 * One test per BBP-299 review round 2 finding that still applies after the
 * simplification, named "r2 finding N". Each asserts the behaviour the
 * finding asked for, so it fails on 78fd34f on its own assertion. Findings 6,
 * 13 and 15 have no test: the code they were about is gone.
 */
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { Effect } from "effect";
import { afterEach, describe, expect, test } from "vitest";
import { issueStart } from "../src/server/agent-api.ts";
import { replayMissed } from "../src/server/hookdeck-replay.ts";
import { Linear } from "../src/server/linear.ts";
import { linearAgentPlugin } from "../src/server/server.ts";
import { sessionWorker } from "../src/server/sessions.ts";
import { openStore } from "../src/server/store.ts";
import {
  agentLinear,
  commandEvents,
  createdEvent,
  type EventRow,
  sessionServices,
  sleep,
  startPlugin,
  status,
  threadWorld,
  turnEvents,
  waitFor,
  notRouting,
} from "./session-fixtures.ts";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function start(options: Parameters<typeof startPlugin>[0] = {}) {
  const started = await startPlugin(options);
  cleanups.push(started.stop);
  return started;
}

type Store = Awaited<ReturnType<typeof startPlugin>>["loaded"]["store"];

/** A session that already runs `threadId`, as a restart finds it. */
function seedRunning(store: Store, sessionId: string, threadId: string, at = Date.now()) {
  store.insertSession(
    {
      sessionId,
      organizationId: "org-1",
      eventSeq: 500 + store.statusSessions(1_000).length,
      webhookTimestamp: at,
      sessionUrl: null,
      issueId: null,
      issueIdentifier: sessionId,
      issueTitle: null,
      teamKey: "ENG",
    },
    at,
  );
  store.patchSession(
    sessionId,
    {
      state: "running",
      threadId,
      environmentId: `env_${threadId}`,
      ackAt: at,
      ackDueAt: null,
      linksSet: true,
      issueChecked: true,
    },
    at,
  );
}

const responses = (linear: ReturnType<typeof agentLinear>, sessionId = "session-1") =>
  linear
    .of(sessionId)
    .filter((a) => a.content.type === "response")
    .map((a) => a.content.body);

const idle = (threadId: string) =>
  ({
    thread: makeThreadResponse({ id: threadId, status: "idle" }),
    lastAssistantText: null,
  }) as never;

// Fixed waits let a test fail on its assertion, not on a timeout; slow machines need the room.
describe("BBP-299 review round 2", { timeout: 20_000 }, () => {
  test("r2 finding 1: a turn that ends while a step's post is in flight still gets its response", async () => {
    const world = threadWorld();
    const step = commandEvents(2, "git status");
    world.events.set("thr_1", [{ seq: 1, type: "turn/started", data: {} }, ...step]);
    const linear = agentLinear();
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let posting = false;
    const base = linear.fetch;
    linear.fetch = async (...args) => {
      if (String(args[1]?.body).includes('"type":"action"')) {
        posting = true;
        await held;
      }
      return base(...args);
    };
    cleanups.push(() => release());
    const { deliver, loaded } = await start({ world, linear });
    await deliver(createdEvent(Date.now()));
    await waitFor(
      () => posting,
      (value) => value,
    );
    world.events.set("thr_1", turnEvents(1, step, "Final reply"));
    await loaded.harness.behavior.emitThreadEvent("thread.idle", idle("thr_1"));
    release();
    await sleep(2_500);
    expect(responses(linear)).toEqual(["Final reply"]);
  });

  test("r2 finding 2: an acknowledgement Linear accepted but whose answer was lost still starts the thread", async () => {
    const linear = agentLinear({ fail: { AgentActivityCreate: ["lost"] } });
    const { deliver, loaded, world } = await start({ linear });
    await deliver(createdEvent(Date.now()));
    await sleep(3_000);
    const session = loaded.store.session("session-1");
    expect(session?.state).toBe("running");
    expect(world.spawns).toHaveLength(1);
    expect(
      linear
        .of("session-1")
        .filter(notRouting)
        .map((a) => a.content.type),
    ).toEqual(["thought"]);
  });

  test("r2 finding 3: with one token left, the issue read and its move are admitted together", async () => {
    const started = await start({ services: false });
    const { store } = started.loaded;
    let t = Date.now();
    const now = () => t;
    store.insertSession(
      {
        sessionId: "s",
        organizationId: "org-1",
        eventSeq: 90,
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
        linksSet: true,
        threadId: "t",
        issueRead: true,
        ackDueAt: null,
        startDueAt: t,
      },
      t,
    );
    const worker = sessionWorker({ store, now } as never);
    const layer = Linear.layer({ store, now, fetch: started.linear.fetch } as never);
    await Effect.runPromise(
      Effect.gen(function* () {
        // 29 reads leave one of the 30 tokens.
        for (let i = 0; i < 29; i += 1) yield* issueStart("org-1", "issue-1");
        for (let i = 0; i < 20 && !store.session("s")!.issueChecked; i += 1) {
          yield* worker.start(store.session("s")!);
          t = Math.max(t, store.session("s")!.startDueAt ?? t);
        }
      }).pipe(Effect.provide(layer)),
    );
    expect(started.linear.opsNamed("IssueMove")).toHaveLength(1);
    expect(started.linear.issue.stateType).toBe("started");
    expect(store.session("s")!.issueChecked).toBe(true);
  });

  describe("r2 finding 4: Hookdeck replay", () => {
    const target = { apiKey: "key", sourceId: "src", connectionId: "web" };

    test("r2 finding 4: a delivery Hookdeck never confirmed is retried after the tunnel reconnects", async () => {
      const { loaded } = await start({ services: false });
      let clock = Date.now();
      let confirm = false;
      let tries = 0;
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("ignored_events")) {
          return Response.json({ models: [{ webhook_id: "web", cause: "CLI_DISCONNECTED" }] });
        }
        if (url.endsWith("/retry")) {
          tries += 1;
          return Response.json({ events: confirm ? [{ webhook_id: "web" }] : null });
        }
        void init;
        return Response.json({
          models: [
            { id: "r", ignored_count: 1, ingested_at: new Date(clock - 600_000).toISOString() },
          ],
        });
      }) as typeof globalThis.fetch;
      const deps = { fetch, store: loaded.store, now: () => clock, horizonMs: 3_600_000 };
      const results = [];
      const connectedAt = clock;
      for (let i = 0; i < 3; i += 1) {
        results.push(
          await replayMissed(deps, { ...target, connectedAt }, new AbortController().signal),
        );
        clock += 61_000;
      }
      expect(tries).toBe(3);
      expect(results[2]).toMatchObject({ gaveUp: 1 });
      // Hookdeck recovers and the tunnel connects again.
      confirm = true;
      const after = await replayMissed(
        deps,
        { ...target, connectedAt: clock },
        new AbortController().signal,
      );
      expect(tries).toBe(4);
      expect(after).toMatchObject({ retried: 1, gaveUp: 0 });
    });

    test("r2 finding 4: an unconfirmed retry waits for its own deadline while sweeps continue past it", async () => {
      const { loaded } = await start({ services: false });
      const clock = Date.now();
      let tries = 0;
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("ignored_events")) {
          return Response.json({ models: [{ cause: "CLI_DISCONNECTED", webhook_id: "web" }] });
        }
        if (init?.method === "POST") {
          tries += 1;
          return Response.json({ events: [] });
        }
        // Requests r0 … r1000, one a millisecond, listed from `ingested_at[gte]` in pages of 100.
        const since = Date.parse(url.searchParams.get("ingested_at[gte]")!);
        const first = Math.max(0, since - (clock - 600_000));
        const startAt = Number(url.searchParams.get("next") ?? first);
        const models = Array.from(
          { length: Math.max(0, Math.min(100, 1001 - startAt)) },
          (_, i) => ({
            id: `r${startAt + i}`,
            ignored_count: startAt + i === 0 ? 1 : 0,
            ingested_at: new Date(clock - 600_000 + startAt + i).toISOString(),
          }),
        );
        return Response.json({
          models,
          pagination: { next: startAt + 100 < 1001 ? String(startAt + 100) : null },
        });
      }) as typeof globalThis.fetch;
      const deps = { fetch, store: loaded.store, now: () => clock, horizonMs: 3_600_000 };
      const results = [];
      for (let i = 0; i < 3; i += 1) {
        results.push(
          await replayMissed(deps, { ...target, connectedAt: clock }, new AbortController().signal),
        );
      }
      expect(tries).toBe(1);
      expect(results[0]!.more).toBe(true);
      expect(results[1]!.more).toBe(false);
      expect(results[2]!.revisitAt).toBe(clock + 60_000);
    });
  });

  test("r2 finding 5: a nested turn's end publishes nothing; the root turn answers with its own message", async () => {
    const root = { kind: "turn" as const, turnId: "root" };
    const child = { kind: "turn" as const, turnId: "child" };
    const nested: EventRow[] = [
      { seq: 1, type: "turn/started", scope: root, data: {} },
      { seq: 2, type: "turn/started", scope: child, data: { parentToolCallId: "tool-1" } },
      {
        seq: 3,
        type: "item/completed",
        scope: child,
        data: { parentToolCallId: "tool-1", item: { type: "agentMessage", text: "child only" } },
      },
      { seq: 4, type: "turn/completed", scope: child, data: { status: "completed" } },
    ];
    const world = threadWorld();
    world.events.set("thr_1", nested);
    const { deliver, linear, loaded } = await start({ world });
    await deliver(createdEvent(Date.now()));
    await waitFor(
      () => world.eventReads.length,
      (n) => n > 0,
    );
    await sleep(600);
    expect(responses(linear)).toEqual([]);
    world.events.set("thr_1", [
      ...nested,
      {
        seq: 5,
        type: "item/completed",
        scope: root,
        data: { item: { type: "agentMessage", text: "root answer" } },
      },
      { seq: 6, type: "turn/completed", scope: root, data: { status: "completed" } },
    ]);
    await loaded.harness.behavior.emitThreadEvent("thread.idle", idle("thr_1"));
    await waitFor(
      () => responses(linear),
      (r) => r.length > 0,
    );
    await sleep(300);
    expect(responses(linear)).toEqual(["root answer"]);
  });

  test("r2 finding 5: a turn without a message never borrows another turn's answer", async () => {
    const world = threadWorld();
    world.events.set("thr_1", [
      { seq: 1, type: "turn/started", data: {} },
      { seq: 2, type: "turn/completed", data: { status: "completed" } },
      ...turnEvents(3, [], "Finished B"),
    ]);
    const { deliver, linear } = await start({ world });
    await deliver(createdEvent(Date.now()));
    const bodies = await waitFor(
      () => responses(linear),
      (r) => r.length === 2,
    );
    expect(bodies[0]).not.toBe("fallback output");
    expect(bodies[0]).not.toBe("Finished B");
    expect(bodies[1]).toBe("Finished B");
  });

  test(
    "r2 finding 8: a thread archived while bb was down still gets the response of its last turn",
    { timeout: 15_000 },
    async () => {
      const world = threadWorld();
      world.archived.add("thr_archived");
      world.events.set("thr_archived", turnEvents(1, [], "finished before archive"));
      // One passing failure while reading it must not lose the response.
      world.failEventReads.set("thr_archived", 1);
      const { loaded, linear, run } = await start({ world, services: false });
      seedRunning(loaded.store, "arch", "thr_archived");
      run();
      await waitFor(
        () => loaded.store.session("arch")?.state,
        (state) => state === "ended",
        12_000,
      );
      expect(responses(linear, "arch")).toEqual(["finished before archive"]);
    },
  );

  test("r2 finding 9: one session's refused PR link does not hold another session's", async () => {
    const world = threadWorld();
    const linear = agentLinear();
    const base = linear.fetch;
    let refused = 0;
    linear.fetch = async (...args) => {
      const body = JSON.parse(String(args[1]?.body ?? "{}"));
      if (
        String(body.query).includes("mutation AgentSessionUpdate") &&
        body.variables?.id === "bad"
      ) {
        refused += 1;
        return Response.json({ errors: [{ message: "access denied" }] }, { status: 403 });
      }
      return base(...args);
    };
    const { loaded, run } = await start({ world, linear, services: false });
    for (const id of ["bad", "good"]) {
      seedRunning(loaded.store, id, id);
      world.prs.set(`env_${id}`, { number: 1, url: `https://github.com/acme/${id}/pull/1` });
    }
    run();
    await waitFor(
      () => refused,
      (n) => n >= 1,
    );
    await sleep(500);
    expect(loaded.store.session("good")!.prUrl).toBe("https://github.com/acme/good/pull/1");
  });

  test("r2 finding 10: a refused issue move is recorded, not taken as done", async () => {
    const linear = agentLinear({ fail: { IssueMove: ["success-false"] } });
    const { deliver, loaded } = await start({ linear });
    await deliver(createdEvent(Date.now()));
    const row = await waitFor(
      async () =>
        (await status(loaded.harness)).sessions.list.find((s) => s.sessionId === "session-1"),
      (found) => (found?.error ?? null) !== null,
    );
    expect(linear.issue.stateType).toBe("backlog");
    expect(row?.error ?? "").toMatch(/moving the issue/);
    expect(row?.pending).toEqual(["issue move"]);
    // BBP-301: still owed, so it is retried, and the diagnostic goes once it is done.
    await waitFor(
      () => loaded.store.session("session-1")?.startDueAt,
      (due) => due === null,
      6_000,
    );
    expect(linear.issue.stateType).toBe("started");
    expect(loaded.store.session("session-1")).toMatchObject({ issueChecked: true, error: null });
  });

  test("r2 finding 11: a working session is listed before twenty newer responded ones", async () => {
    const { loaded } = await start({ services: false });
    const store = loaded.store;
    const time = Date.now();
    for (let i = 0; i < 21; i += 1) {
      seedRunning(store, `s${i}`, `t${i}`, time + i);
      store.recordActivity(`s${i}`, i === 0 ? "action" : "response", time + i);
    }
    const out = JSON.parse((await loaded.harness.behavior.runCli(["status", "--json"])).stdout) as {
      sessions: { list: Array<{ sessionId: string; state: string }> };
    };
    expect(out.sessions.list[0]).toMatchObject({ sessionId: "s0", state: "working" });
  });

  test(
    "r2 finding 12: a workspace's Retry-After survives a reload",
    { timeout: 15_000 },
    async () => {
      const linear = agentLinear({
        fail: { AgentActivityCreate: [{ status: 429, retryAfterS: 60 }] },
      });
      const started = await start({ linear });
      await started.deliver(createdEvent(Date.now()));
      await waitFor(
        () => started.loaded.store.session("session-1")?.ackDueAt,
        (due) => typeof due === "number" && due > Date.now() + 30_000,
      );
      const reloaded = await started.loaded.harness.lifecycle.reload(
        linearAgentPlugin({ fetch: linear.fetch, now: () => Date.now() }),
      );
      openStore(reloaded.bb.storage).insertSession(
        {
          sessionId: "fresh",
          organizationId: "org-1",
          eventSeq: 999,
          webhookTimestamp: Date.now(),
          sessionUrl: null,
          issueId: null,
          issueIdentifier: null,
          issueTitle: null,
          teamKey: null,
        },
        Date.now(),
      );
      const services = sessionServices(reloaded.harness).map((name) =>
        reloaded.harness.behavior.runService(name),
      );
      cleanups.push(async () => {
        for (const service of services) service.controller.abort();
        await Promise.allSettled(services.map((service) => service.done));
      });
      await sleep(2_500);
      expect(linear.of("fresh")).toEqual([]);
    },
  );

  test("r2 finding 14: new thread events do not cut a final response's retry wait short", async () => {
    const world = threadWorld();
    world.events.set("thr_1", turnEvents(1, [], "Done."));
    const linear = agentLinear();
    const base = linear.fetch;
    let responsePosts = 0;
    linear.fetch = async (...args) => {
      if (String(args[1]?.body).includes('"type":"response"')) {
        responsePosts += 1;
        if (responsePosts === 1)
          return Response.json({ errors: [{ message: "busy" }] }, { status: 503 });
      }
      return base(...args);
    };
    const { deliver, loaded } = await start({ world, linear });
    await deliver(createdEvent(Date.now()));
    await waitFor(
      () => responsePosts,
      (n) => n === 1,
    );
    for (let i = 0; i < 5; i += 1) {
      await loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: makeThreadResponse({ id: "thr_1", status: "active", environmentId: "env_thr_1" }),
        sequence: 10 + i,
      } as never);
      await sleep(100);
    }
    expect(responsePosts).toBe(1);
    await waitFor(
      () => responses(linear),
      (r) => r.length === 1,
    );
  });
});
