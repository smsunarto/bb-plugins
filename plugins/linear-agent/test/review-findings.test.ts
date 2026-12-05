/**
 * One test per BBP-299 review finding (round 1), named "finding N". Each uses
 * only the plugin's public surface (webhooks, bb events, the CLI, session
 * rows), so scripts/review-proof.ts can run this file against the reviewed
 * commit and show that every test fails there. Finding 8 lives in
 * hookdeck.test.ts, next to the tunnel it needs.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, test } from "vitest";
import { linearAgentPlugin } from "../src/server/server.ts";
import { openStore } from "../src/server/store.ts";
import { freePort, loadPlugin } from "./fixtures.ts";
import {
  agentLinear,
  commandEvents,
  createdEvent,
  type EventRow,
  expectNoSecret,
  postedText,
  realClock,
  seedWorkspace,
  sessionServices,
  SETTINGS,
  sleep,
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

async function start(options: Parameters<typeof startPlugin>[0] = {}) {
  const started = await startPlugin(options);
  cleanups.push(started.stop);
  return started;
}

type Store = Awaited<ReturnType<typeof startPlugin>>["loaded"]["store"];

/** Seeds a session that already runs a thread; works on every schema version of the row. */
function seedRunning(
  store: Store,
  index: number,
  extra: { environmentId?: string; createdAt?: number; threadId?: string } = {},
) {
  const now = Date.now();
  store.insertSession(
    {
      sessionId: `s${index}`,
      organizationId: "org-1",
      eventSeq: 10_000 + index,
      webhookTimestamp: now,
      sessionUrl: null,
      issueId: null,
      issueIdentifier: `ENG-${index}`,
      issueTitle: null,
      teamKey: "ENG",
    },
    extra.createdAt ?? now,
  );
  store.patchSession(
    `s${index}`,
    {
      state: "running",
      threadId: extra.threadId ?? `thr_s${index}`,
      ackAt: now,
      linksSet: true,
      issueChecked: true,
      ...(extra.environmentId ? { environmentId: extra.environmentId } : {}),
    },
    now,
  );
}

/** Patches with `extra` columns when this schema has them, else without. */
function patchAny(store: Store, sessionId: string, patch: object, extra: object) {
  try {
    store.patchSession(sessionId, { ...patch, ...extra } as never, Date.now());
  } catch {
    store.patchSession(sessionId, patch as never, Date.now());
  }
}

const idle = (threadId: string, text: string | null = null) =>
  ({
    thread: makeThreadResponse({ id: threadId, status: "idle" }),
    lastAssistantText: text,
  }) as never;

describe("BBP-299 review round 1", () => {
  test("finding 1: a command posts its program names, never its arguments", async () => {
    const commands = [
      "curl -u admin:hunter2pass https://api.example.com/x",
      "mysql -pS3cretPassw0rd shop",
      "DEPLOY_KEY=k3yvalue123456 bun test",
      "curl -H 'Cookie: session=c00kieValue99' https://x.example.com",
      "/bin/bash -lc 'PGPASSWORD=pgpass777 psql -h db.internal'",
    ];
    const world = threadWorld();
    // thr_1 runs all five in one turn (posted as one "Ran 5 steps"); thr_2 runs one.
    world.events.set(
      "thr_1",
      turnEvents(
        1,
        commands.flatMap((command, i) => commandEvents(2 + i * 2, command)),
        "Done.",
      ),
    );
    world.events.set("thr_2", turnEvents(1, commandEvents(2, commands[0]!), "Done."));
    const { deliver, linear } = await start({ world });
    await deliver(createdEvent(Date.now(), { sessionId: "multi" }));
    await waitFor(
      () => linear.of("multi").filter((a) => a.content.type === "response").length,
      (n) => n === 1,
    );
    await deliver(createdEvent(Date.now(), { sessionId: "single" }));
    await waitFor(
      () => linear.of("single").filter((a) => a.content.type === "response").length,
      (n) => n === 1,
    );
    const text = postedText(linear);
    expect(text).toContain("curl");
    expectNoSecret(text, [
      "hunter2pass",
      "admin:",
      "S3cretPassw0rd",
      "k3yvalue123456",
      "DEPLOY_KEY",
      "c00kieValue99",
      "pgpass777",
      "db.internal",
      "api.example.com",
    ]);
  });

  test(
    "finding 2: a new session's acknowledgement does not wait for other sessions' spawns",
    { timeout: 20_000 },
    async () => {
      const world = threadWorld({ spawnDelayMs: 4_000 });
      const { deliver, linear } = await start({ world });
      await Promise.all(
        [1, 2, 3, 4].map((n) => deliver(createdEvent(Date.now(), { sessionId: `busy-${n}` }))),
      );
      await waitFor(
        () => world.spawns.length,
        (n) => n === 4,
      );
      const sent = Date.now();
      await deliver(createdEvent(sent, { sessionId: "fifth" }));
      const [ack] = await waitFor(
        () => linear.of("fifth"),
        (a) => a.length > 0,
        10_000,
      );
      expect(ack!.content.type).toBe("thought");
      expect(ack!.at - sent).toBeLessThan(1_500);
    },
  );

  test("finding 3: an issue someone finished while the thread provisioned is not moved back", async () => {
    const world = threadWorld();
    const linear = agentLinear({ issue: { stateType: "backlog" } });
    world.onSpawn = () => {
      linear.issue.stateType = "completed";
    };
    const { deliver } = await start({ world, linear });
    await deliver(createdEvent(Date.now()));
    await waitFor(
      () => linear.opsNamed("IssueStart").length >= 2 || linear.opsNamed("IssueMove").length > 0,
      (done) => done,
    );
    await sleep(300);
    expect(linear.opsNamed("IssueMove")).toHaveLength(0);
    expect(linear.issue.stateType).toBe("completed");
  });

  test(
    "finding 4: a transient Linear error is retried, never replaced by a made-up branch or a skipped move",
    { timeout: 15_000 },
    async () => {
      const linear = agentLinear({
        fail: { IssueStart: [{ status: 503 }], IssueMove: [{ status: 503 }] },
      });
      const { deliver, world } = await start({ linear });
      await deliver(createdEvent(Date.now()));
      await waitFor(
        () => world.spawns.length,
        (n) => n === 1,
      );
      const prompt = world.spawns[0]!.prompt as string;
      // Linear's branch name, not the lower-cased identifier.
      expect(prompt).toContain("`scott/eng-42-fix-login`");
      await waitFor(
        () => linear.opsNamed("IssueMove").length,
        (n) => n >= 2,
      );
      expect(linear.issue.stateType).toBe("started");
    },
  );

  test(
    "finding 5: a failed event read or a long turn still posts every step, then the response once, last",
    { timeout: 20_000 },
    async () => {
      const world = threadWorld();
      world.failEventReads.set("thr_1", 1);
      world.status.set("thr_1", "idle");
      world.events.set("thr_1", turnEvents(1, commandEvents(2, "git status"), "Short turn done."));
      // thr_2: 250 commands, 503 events, five pages and more.
      const many: EventRow[] = [];
      for (let i = 0; i < 250; i += 1) many.push(...commandEvents(2 + i * 2, `git log -${i}`));
      world.events.set("thr_2", turnEvents(1, many, "Long turn done."));
      world.status.set("thr_2", "idle");
      const { deliver, linear, loaded } = await start({ world });

      await deliver(createdEvent(Date.now(), { sessionId: "short" }));
      await waitFor(
        () => world.spawns.length,
        (n) => n === 1,
      );
      await loaded.harness.behavior.emitThreadEvent(
        "thread.idle",
        idle("thr_1", "Short turn done."),
      );
      await deliver(createdEvent(Date.now(), { sessionId: "long" }));
      await waitFor(
        () => world.spawns.length,
        (n) => n === 2,
      );
      await loaded.harness.behavior.emitThreadEvent(
        "thread.idle",
        idle("thr_2", "Long turn done."),
      );

      for (const [session, reply] of [
        ["short", "Short turn done."],
        ["long", "Long turn done."],
      ] as const) {
        const posted = await waitFor(
          () => linear.of(session).filter((a) => a.content.type !== "thought"),
          (rows) => rows.some((a) => a.content.type === "response"),
          12_000,
        );
        await sleep(300);
        const after = linear.of(session).filter((a) => a.content.type !== "thought");
        expect(after.filter((a) => a.content.type === "response")).toHaveLength(1);
        expect(after.at(-1)!.content).toMatchObject({ type: "response", body: reply });
        expect(posted.some((a) => a.content.type === "action")).toBe(true);
      }
    },
  );

  test(
    "finding 6: a finished step queued when bb restarts is still posted after it",
    { timeout: 20_000 },
    async () => {
      const world = threadWorld();
      const running: EventRow[] = [
        { seq: 1, type: "turn/started", data: {} },
        commandEvents(2, "git status")[0]!,
      ];
      world.events.set("thr_1", running);
      const started = await start({ world });
      await started.deliver(createdEvent(Date.now()));
      await waitFor(
        () => started.linear.of("session-1").filter((a) => a.content.type === "action"),
        (a) => a.length === 1,
      );
      // The step finishes inside the 5 s gap between posts; bb restarts before the next.
      world.events.set("thr_1", [...running, commandEvents(2, "git status")[1]!]);
      await started.loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: makeThreadResponse({ id: "thr_1", status: "active", environmentId: "env_thr_1" }),
        sequence: 3,
      } as never);
      await sleep(800);
      const reloaded = await started.loaded.harness.lifecycle.reload(
        linearAgentPlugin({ fetch: started.linear.fetch, now: () => Date.now() }),
      );
      const services = sessionServices(reloaded.harness).map((name) =>
        reloaded.harness.behavior.runService(name),
      );
      cleanups.push(async () => {
        for (const service of services) service.controller.abort();
        await Promise.allSettled(services.map((service) => service.done));
      });
      const finished = await waitFor(
        () =>
          started.linear
            .of("session-1")
            .filter((a) => a.content.type === "action" && a.content.result !== undefined),
        (a) => a.length > 0,
        10_000,
      );
      expect(finished[0]!.content.result).toContain("exit 0");
    },
  );

  test(
    "finding 7: after a restart every running session is mirrored, not only the newest 500",
    { timeout: 30_000 },
    async () => {
      const world = threadWorld();
      world.events.set("thr_s0", turnEvents(1, [], "The oldest session's reply."));
      const { linear, loaded } = await start({
        world,
        before: ({ store }) => {
          const now = Date.now();
          for (let i = 0; i <= 500; i += 1)
            seedRunning(store, i, { createdAt: now - (501 - i) * 1_000 });
        },
      });
      await sleep(1_000);
      await loaded.harness.behavior.emitThreadEvent(
        "thread.idle",
        idle("thr_s0", "The oldest session's reply."),
      );
      const [reply] = await waitFor(
        () => linear.of("s0").filter((a) => a.content.type === "response"),
        (a) => a.length === 1,
        20_000,
      );
      expect(reply!.content.body).toBe("The oldest session's reply.");
    },
  );

  test("finding 9: recovering an interrupted spawn finds its thread past the first page", async () => {
    const world = threadWorld();
    for (let i = 0; i < 250; i += 1) {
      world.existing.push({ id: `thr_other_${i}`, projectId: "proj_eng", sessionId: `other-${i}` });
    }
    // Oldest, so last in bb's newest-first listing.
    world.existing.push({ id: "thr_made", projectId: "proj_eng", sessionId: "session-1" });
    const started = await start({ world, services: false });
    started.run(["webhook-listener"]);
    await started.deliver(createdEvent(Date.now()));
    const store = started.loaded.store;
    await waitFor(
      () => store.eventCount(),
      (n) => n === 1,
    );
    store.insertSession(
      {
        sessionId: "session-1",
        organizationId: "org-1",
        eventSeq: 1,
        webhookTimestamp: Date.now(),
        sessionUrl: null,
        issueId: "issue-1",
        issueIdentifier: "ENG-42",
        issueTitle: "Fix login redirect",
        teamKey: "ENG",
      },
      Date.now(),
    );
    // As a restart in the middle of a spawn leaves the row.
    patchAny(
      store,
      "session-1",
      { state: "starting", projectId: "proj_eng", ackAt: Date.now() },
      { startDueAt: Date.now(), issueRead: true, branchName: "scott/eng-42-fix-login" },
    );
    started.run(
      sessionServices(started.loaded.harness).filter((name) => name !== "webhook-listener"),
    );
    const session = await waitFor(
      () => store.session("session-1"),
      (row) => row?.state === "running",
    );
    expect(session?.threadId).toBe("thr_made");
    expect(world.spawns).toHaveLength(0);
  });

  test(
    "finding 10: every eligible session is asked about its pull request, in turn",
    { timeout: 20_000 },
    async () => {
      const world = threadWorld();
      // The oldest of 201 sessions has a PR.
      world.prs.set("env_s0", { number: 7, url: "https://github.com/acme/app/pull/7" });
      const { linear, loaded } = await start({
        world,
        before: ({ store }) => {
          const now = Date.now();
          for (let i = 0; i <= 200; i += 1) {
            seedRunning(store, i, {
              environmentId: `env_s${i}`,
              createdAt: now - (201 - i) * 1_000,
            });
          }
        },
      });
      await waitFor(
        () => world.prCalls.length,
        (n) => n >= 1,
      );
      // A turn ending asks again soon.
      await loaded.harness.behavior.emitThreadEvent("thread.idle", idle("thr_s5"));
      await waitFor(
        () => new Set(world.prCalls.flat()).size,
        (n) => n === 201,
        12_000,
      );
      expect(world.prCalls.every((keys) => keys.length <= 200)).toBe(true);
      await waitFor(
        () => linear.opsNamed("AgentSessionUpdate").filter((o) => o.variables.id === "s0"),
        (ops) => ops.length === 1,
      );
    },
  );

  test(
    "finding 11: links are only ever added, so a retried thread link cannot remove the PR link",
    { timeout: 15_000 },
    async () => {
      const world = threadWorld();
      world.prs.set("env_thr_1", { number: 3, url: "https://github.com/acme/app/pull/3" });
      const linear = agentLinear({ fail: { AgentSessionUpdate: [{ status: 503 }] } });
      const { deliver } = await start({ world, linear });
      await deliver(createdEvent(Date.now()));
      const updates = await waitFor(
        () => linear.opsNamed("AgentSessionUpdate"),
        (ops) =>
          ops.some((o) => JSON.stringify(o.variables).includes("pull/3")) &&
          ops.filter((o) => JSON.stringify(o.variables).includes("bb thread")).length >= 2,
        12_000,
      );
      for (const update of updates) {
        expect(update.variables.input).not.toHaveProperty("externalUrls");
        expect(update.variables.input).toHaveProperty("addedExternalUrls");
      }
    },
  );

  test("finding 12: status lists the active session before twenty newer finished ones", async () => {
    const { loaded } = await start({
      services: false,
      before: ({ store }) => {
        const now = Date.now();
        seedRunning(store, 0, { createdAt: now - 60_000 });
        for (let i = 1; i <= 20; i += 1) {
          store.insertSession(
            {
              sessionId: `done-${i}`,
              organizationId: "org-1",
              eventSeq: 20_000 + i,
              webhookTimestamp: now,
              sessionUrl: null,
              issueId: null,
              issueIdentifier: `OLD-${i}`,
              issueTitle: null,
              teamKey: "ENG",
            },
            now - 60_000 + i * 1_000,
          );
          store.patchSession(`done-${i}`, { state: "expired" }, now);
        }
      },
    });
    const out = JSON.parse((await loaded.harness.behavior.runCli(["status", "--json"])).stdout) as {
      sessions: { list: Array<{ sessionId: string }> };
    };
    expect(out.sessions.list[0]?.sessionId).toBe("s0");
  });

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
    const loaded = await loadPlugin({
      fetch: globalThis.fetch,
      clock: realClock,
      settings: { ...SETTINGS, linearApiUrl: `http://127.0.0.1:${redirectPort}` },
      sdk: threadSdk(threadWorld()) as never,
    });
    cleanups.push(() => loaded.harness.lifecycle.dispose());
    const printed = JSON.parse(
      (await loaded.harness.behavior.runCli(["install", "--json"])).stdout,
    ) as {
      authorizeUrl: string;
    };
    const state = new URL(printed.authorizeUrl).searchParams.get("state")!;
    const callback = await loaded.harness.behavior.fetchHttp(
      "GET",
      `/oauth/callback?code=the-code&state=${encodeURIComponent(state)}`,
    );
    expect(callback.status).toBe(400);
    expect(received).toHaveLength(0);
  });

  test("finding 14: structured guidance reaches the prompt even when the issue text mentions a guidance tag", async () => {
    const { deliver, world } = await start();
    await deliver(
      createdEvent(Date.now(), {
        promptContext:
          '<issue identifier="ENG-42"><title>Docs</title><description>Explain the <guidance> tag in the docs.</description></issue>',
      }),
    );
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    const prompt = world.spawns[0]!.prompt as string;
    expect(prompt).toContain("Open PRs as drafts.");
    expect(prompt).toContain("Write tests.");
  });

  test("finding 15: an activity Linear answers with success: false is not taken as posted", async () => {
    const linear = agentLinear({ failSession: { "session-1": ["success-false"] } });
    const { deliver, world, loaded } = await start({ linear });
    await deliver(createdEvent(Date.now()));
    const out = await waitFor(
      () => status(loaded.harness),
      (s) => world.spawns.length > 0 || s.sessions.list.some((row) => row.state === "failed"),
    );
    expect(world.spawns).toHaveLength(0);
    expect(out.sessions.list[0]?.state).toBe("failed");
  });

  test("finding 16: one session's slow event read does not hold another session's response", async () => {
    let release = () => {};
    const world = threadWorld();
    world.holdEvents.set("thr_s0", new Promise<void>((resolve) => (release = resolve)));
    cleanups.push(() => release());
    world.events.set("thr_s1", turnEvents(1, [], "The other session's reply."));
    const { linear, loaded } = await start({
      world,
      before: ({ store }) => {
        seedRunning(store, 0, { createdAt: Date.now() - 2_000 });
        seedRunning(store, 1, { createdAt: Date.now() - 1_000 });
      },
    });
    await waitFor(
      () => world.eventReads.includes("thr_s0"),
      (read) => read,
    );
    await loaded.harness.behavior.emitThreadEvent(
      "thread.idle",
      idle("thr_s1", "The other session's reply."),
    );
    const [reply] = await waitFor(
      () => linear.of("s1").filter((a) => a.content.type === "response"),
      (a) => a.length === 1,
      4_000,
    );
    expect(reply!.content.body).toBe("The other session's reply.");
  });

  test("finding 17: a step that takes a while does not make the scheduler rescan in a loop", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    cleanups.push(() => release());
    const linear = agentLinear({ failSession: { "session-1": [{ status: 503 }, { hold: held }] } });
    const started = await start({ linear });
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => linear.opsNamed("AgentActivityCreate").length,
      (n) => n === 2,
      10_000,
    );
    const storage = started.loaded.bb.storage as {
      database: () => { prepare: (sql: string) => unknown };
    };
    const database = storage.database.bind(storage);
    let statements = 0;
    storage.database = () => {
      const db = database();
      return new Proxy(db, {
        get(target, property) {
          if (property === "prepare") {
            return (sql: string) => {
              statements += 1;
              return target.prepare(sql);
            };
          }
          const value: unknown = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
    await sleep(1_500);
    storage.database = database;
    expect(statements).toBeLessThan(40);
  });

  test("finding 18: a session whose acknowledgement Linear refuses ends as failed, not active", async () => {
    const linear = agentLinear({ failSession: { "session-1": [{ status: 400 }] } });
    const { deliver, loaded, world } = await start({ linear });
    await deliver(createdEvent(Date.now()));
    const out = await waitFor(
      () => status(loaded.harness),
      (s) => s.sessions.list.some((row) => row.state === "failed"),
    );
    expect(out.sessions.list[0]?.state).toBe("failed");
    expect(world.spawns).toHaveLength(0);
  });

  test(
    "finding 19: work not started 30 minutes after the request is not started after a restart",
    { timeout: 20_000 },
    async () => {
      const clock = { now: Date.now() };
      let release = () => {};
      const linear = agentLinear({
        fail: { IssueStart: [{ hold: new Promise<void>((resolve) => (release = resolve)) }] },
      });
      cleanups.push(() => release());
      const started = await start({ linear, clock });
      await started.deliver(createdEvent(clock.now));
      await waitFor(
        () => linear.opsNamed("IssueStart").length,
        (n) => n === 1,
      );
      expect(linear.of("session-1").map((a) => a.content.type)).toEqual(["thought"]);
      // bb stops before the spawn and comes back 31 minutes later.
      clock.now += 31 * 60_000;
      const reloaded = await started.loaded.harness.lifecycle.reload(
        linearAgentPlugin({ fetch: linear.fetch, now: () => clock.now }),
      );
      const services = sessionServices(reloaded.harness).map((name) =>
        reloaded.harness.behavior.runService(name),
      );
      cleanups.push(async () => {
        for (const service of services) service.controller.abort();
        await Promise.allSettled(services.map((service) => service.done));
      });
      const store = openStore(reloaded.bb.storage);
      const session = await waitFor(
        () => store.session("session-1"),
        (row) => row !== null && row.state !== "new" && row.state !== "starting",
        10_000,
      );
      expect(session?.state).toBe("expired");
      expect(started.world.spawns).toHaveLength(0);
      await waitFor(
        () => linear.of("session-1").map((a) => a.content.type),
        (types) => types.includes("error"),
      );
    },
  );

  test(
    "finding 20: a rate limit pauses every Linear call of that workspace, and only that one",
    { timeout: 20_000 },
    async () => {
      const linear = agentLinear({ failSession: { first: [{ status: 429, retryAfterS: 3 }] } });
      const started = await start({
        linear,
        before: ({ store }) => seedWorkspace(store, "org-2", Date.now()),
      });
      await started.deliver(createdEvent(Date.now(), { sessionId: "first" }));
      const limited = await waitFor(
        () => linear.opsNamed("AgentActivityCreate"),
        (ops) => ops.length === 1,
      );
      const limitedAt = limited[0]!.at;
      await sleep(300);
      await started.deliver(createdEvent(Date.now(), { sessionId: "same-workspace" }));
      const otherSent = Date.now();
      await started.deliver(
        createdEvent(otherSent, { sessionId: "other-workspace", organizationId: "org-2" }),
      );
      const [other] = await waitFor(
        () => linear.of("other-workspace"),
        (a) => a.length > 0,
      );
      expect(other!.at - otherSent).toBeLessThan(1_500);
      const [same] = await waitFor(
        () => linear.of("same-workspace"),
        (a) => a.length > 0,
        10_000,
      );
      expect(same!.at - limitedAt).toBeGreaterThanOrEqual(2_900);
      const callsDuringPause = linear
        .opsNamed("AgentActivityCreate")
        .filter((o) => o.at > limitedAt && o.at < limitedAt + 2_900)
        .filter(
          (o) =>
            (o.variables.input as { agentSessionId: string }).agentSessionId !== "other-workspace",
        );
      expect(callsDuringPause).toHaveLength(0);
    },
  );

  test("finding 21: a session is routed by the team of the issue Linear returns", async () => {
    const linear = agentLinear({ issue: { teamKey: "ENG", identifier: "ENG-42" } });
    const { deliver, world, loaded } = await start({ linear });
    await deliver(createdEvent(Date.now(), { issue: false }));
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    expect(world.spawns[0]!.projectId).toBe("proj_eng");
    const out = await status(loaded.harness);
    expect(out.sessions.list[0]?.issue).toBe("ENG-42");
  });
});

async function listen(server: Server): Promise<number> {
  const port = await freePort();
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return port;
}
