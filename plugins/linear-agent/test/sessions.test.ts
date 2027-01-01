import { readFileSync } from "node:fs";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { Effect } from "effect";
import { describe, expect, test, vi } from "vite-plus/test";
import { final } from "../src/server/activities.ts";
import { issueStart } from "../src/server/agent-api.ts";
import { questionNotice } from "../src/server/conversation.ts";
import { Linear } from "../src/server/linear.ts";
import { sessionWorker } from "../src/server/sessions.ts";
import { settingsDescriptors, withoutUrlCredentials } from "../src/server/settings.ts";
import { readStatusJson, SECRETS, sign } from "./fixtures.ts";
import {
  agentLinear,
  commandEvents,
  createdEvent,
  type EventRow,
  expectNoSecret,
  idleEvent,
  type LinearScript,
  notRouting,
  postedText,
  responses,
  seedOutboundSession,
  seedRunningSession,
  seedSessionRow,
  seedWorkspace,
  sessionServices,
  sleep,
  type Started,
  status,
  threadSdk,
  threadWorld,
  turnEvents,
  useSessionHarness,
  waitFor,
} from "./session-fixtures.ts";

const { cleanups, start, restart, lanes } = useSessionHarness();

type Store = Started["loaded"]["store"];

const seedIndexed = (
  store: Store,
  index: number,
  extra: { environmentId?: string; createdAt?: number; threadId?: string } = {},
) =>
  seedRunningSession(store, {
    sessionId: `s${index}`,
    threadId: extra.threadId ?? `thr_s${index}`,
    eventSeq: 10_000 + index,
    issueIdentifier: `ENG-${index}`,
    environmentId: extra.environmentId,
    createdAt: extra.createdAt,
    patchedAt: Date.now(),
  });

const seedNamed = (store: Store, sessionId: string, threadId: string, at = Date.now()) =>
  seedRunningSession(store, {
    sessionId,
    threadId,
    eventSeq: 500 + store.statusSessions(1_000).length,
    environmentId: `env_${threadId}`,
    ackDueAt: null,
    createdAt: at,
  });

/** Events a real thread on the bb test instance produced: reasoning, one command, a reply. */
const FIXTURE_ROWS = JSON.parse(
  readFileSync(new URL("./thread-events.fixture.json", import.meta.url), "utf8"),
) as EventRow[];

const types = (rows: Array<{ content: { type: string } }>) => rows.map((a) => a.content.type);

const thread = (state: "active" | "idle" | "error" = "active") =>
  makeThreadResponse({ id: "thr_1", status: state, environmentId: "env_thr_1" });

describe("session start", () => {
  test("a created event is acknowledged from the event log, not in the HTTP handler", async () => {
    const started = await start({ services: false });
    started.run(["webhook-listener"]);
    expect((await started.deliver(createdEvent(Date.now()))).status).toBe(200);
    // The handler only logged it: nothing went to Linear.
    expect(started.linear.ops).toEqual([]);
    expect(started.loaded.store.pendingEvents(10).map((e) => e.action)).toEqual(["created"]);

    started.run(sessionServices(started.loaded.harness).filter((n) => n !== "webhook-listener"));
    const [ack] = await waitFor(
      () => started.linear.activities,
      (a) => a.length >= 1,
    );
    expect(ack).toMatchObject({
      ephemeral: true,
      agentSessionId: "session-1",
      content: { type: "thought", body: "Starting a bb thread on ENG-42." },
    });
    await waitFor(
      async () => (await readStatusJson(started.loaded.harness)).sessions.ackLagMs.last,
      (last) => last !== null,
    );
  });

  test("spawns one worktree thread in the team's project, links it additively, and starts the issue", async () => {
    const { deliver, world, linear, loaded } = await start();
    await deliver(createdEvent(Date.now()));
    await waitFor(
      () => linear.opsNamed("IssueMove").length,
      (n) => n === 1,
    );
    expect(world.spawns).toHaveLength(1);
    expect(world.spawns[0]).toMatchObject({
      projectId: "proj_eng",
      title: "ENG-42: Fix login redirect",
      environment: {
        type: "host",
        hostId: "host_main",
        workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
      },
      pluginMetadata: {
        linearAgentSessionId: "session-1",
        linearOrganizationId: "org-1",
        linearIssueId: "issue-1",
      },
    });
    const prompt = world.spawns[0]!.prompt as string;
    expect(prompt).toContain("`scott/eng-42-fix-login`");
    expect(prompt).toContain("<description>Users land on /404.</description>");
    expect(prompt).toMatch(
      /team Engineering">\nOpen PRs as drafts\.[\s\S]*workspace">\nWrite tests\./,
    );
    expect(linear.opsNamed("AgentSessionUpdate")[0]?.variables).toEqual({
      id: "session-1",
      input: {
        summary: "ENG-42: Fix login redirect",
        addedExternalUrls: [
          { label: "bb thread", url: "https://bb.example.com/projects/proj_eng/threads/thr_1" },
        ],
      },
    });
    expect(linear.opsNamed("IssueMove")[0]?.variables).toEqual({
      id: "issue-1",
      stateId: "state-progress",
    });
    const out = await status(loaded.harness);
    expect(out.sessions.list[0]).toMatchObject({ issue: "ENG-42", threadId: "thr_1" });
  });

  test("a title carrying a credential is redacted before the session stores it", async () => {
    const marker = `ghp_${"Z".repeat(36)}`;
    const { deliver, world, loaded } = await start({
      linear: agentLinear({ issue: { title: `Rotate ${marker}` } }),
    });
    await deliver(
      createdEvent(Date.now(), {
        promptContext: `<issue identifier="ENG-42"><title>Rotate ${marker}</title></issue>`,
      }),
    );
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    expect(loaded.store.session("session-1")!.issueTitle).toBe("Rotate [redacted]");
    expect(world.spawns[0]!.title).not.toContain(marker);
    expect(world.spawns[0]!.prompt).not.toContain(marker);
  });

  test("an unmapped team uses the default project; an issue already started stays where it is", async () => {
    const linear = agentLinear({ issue: { stateType: "started", teamKey: "WEB" } });
    const { deliver, world } = await start({ linear });
    await deliver(createdEvent(Date.now(), { teamKey: "WEB" }));
    await waitFor(
      () => linear.opsNamed("IssueStart").length,
      (n) => n >= 2,
    );
    await sleep(100);
    expect(world.spawns[0]?.projectId).toBe("proj_default");
    expect(linear.opsNamed("IssueMove")).toEqual([]);
  });

  test("with no project for the team, the session gets an error and no thread", async () => {
    const linear = agentLinear({ issue: { teamKey: "WEB" } });
    const { deliver, world } = await start({ linear, settings: { defaultProject: "" } });
    await deliver(createdEvent(Date.now(), { teamKey: "WEB" }));
    const posted = await waitFor(
      () => linear.activities,
      (a) => a.length === 2,
    );
    expect(types(posted)).toEqual(["thought", "error"]);
    expect(posted[1]?.content.body).toMatch(/no project for Linear team WEB/);
    expect(world.spawns).toEqual([]);
  });

  test("duplicate, replayed and re-signed created events never spawn twice, across a restart", async () => {
    const started = await start();
    const sent = Date.now();
    await Promise.all([
      started.deliver(createdEvent(sent), "delivery-a"),
      started.deliver(createdEvent(sent + 1), "delivery-b"),
    ]);
    await waitFor(
      () => started.linear.opsNamed("IssueMove").length,
      (n) => n === 1,
    );
    expect(started.world.spawns).toHaveLength(1);

    const reloaded = await restart(started);
    const after = await waitFor(
      () => status(reloaded.harness),
      (s) => s.listener.state === "listening",
    );
    const port = after.listener.state === "listening" ? after.listener.port : 0;
    const body = createdEvent(sent + 2);
    await fetch(`http://127.0.0.1:${port}/linear/webhook`, {
      method: "POST",
      headers: { "linear-signature": sign(body), "linear-delivery": "delivery-c" },
      body,
    });
    await waitFor(
      () => reloaded.store.eventCount(),
      (n) => n === 3,
    );
    await waitFor(
      () => reloaded.store.pendingEvents(10).length,
      (n) => n === 0,
    );
    await sleep(120);
    expect(started.world.spawns).toHaveLength(1);
    expect(reloaded.store.session("session-1")?.threadId).toBe("thr_1");
    expect(
      started.linear.activities.filter((a) => a.content.type === "thought" && notRouting(a)),
    ).toHaveLength(1);
  });

  test("a session first seen after Linear's 30-minute stale horizon gets an error, not a thread", async () => {
    const { deliver, linear, world, loaded } = await start();
    await deliver(createdEvent(Date.now() - 31 * 60_000));
    const posted = await waitFor(
      () => linear.activities,
      (a) => a.length === 1,
    );
    expect(types(posted)).toEqual(["error"]);
    expect(posted[0]?.content.body).toMatch(/31 minutes after it was sent/);
    expect(world.spawns).toEqual([]);
    expect(loaded.store.session("session-1")?.state).toBe("expired");
  });

  test("a Linear outage on the acknowledgement is retried within seconds", async () => {
    const linear = agentLinear({ fail: { AgentActivityCreate: [{ status: 503 }] } });
    const sent = Date.now();
    const { deliver, world } = await start({ linear });
    await deliver(createdEvent(sent));
    const [ack] = await waitFor(
      () => linear.activities,
      (a) => a.length >= 1,
    );
    expect(ack?.content.type).toBe("thought");
    expect(ack!.at - sent).toBeLessThan(3_000);
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
  });

  test("a spawn resumed from a row an older version wrote redacts its stored title", async () => {
    const marker = `ghp_${"W".repeat(36)}`;
    const world = threadWorld();
    const started = await start({ world, services: false });
    started.run(["webhook-listener"]);
    await started.deliver(
      createdEvent(Date.now(), {
        promptContext: `<issue identifier="ENG-42"><title>Rotate ${marker}</title></issue>`,
      }),
    );
    const store = started.loaded.store;
    await waitFor(
      () => store.eventCount(),
      (n) => n === 1,
    );
    // As the version before titles were redacted left it: read, unredacted, not spawned yet.
    seedSessionRow(store, {
      sessionId: "session-1",
      eventSeq: 1,
      issueId: "issue-1",
      issueIdentifier: "ENG-42",
      issueTitle: `Rotate ${marker}`,
      teamKey: "ENG",
    });
    store.patchSession(
      "session-1",
      {
        state: "starting",
        issueRead: true,
        projectId: "proj_eng",
        ackAt: Date.now(),
        startDueAt: Date.now(),
      },
      Date.now(),
    );
    started.run(sessionServices(started.loaded.harness).filter((n) => n !== "webhook-listener"));
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    expect(world.spawns[0]!.title).toBe("ENG-42: Rotate [redacted]");
    expect(world.spawns[0]!.prompt).toContain("Rotate [redacted]");
    expect(world.spawns[0]!.prompt).not.toContain(marker);
    expect(JSON.stringify(world.spawns)).not.toContain(marker);
  });

  test("a restart mid-spawn whose spawn never reached bb spawns exactly once", async () => {
    const world = threadWorld({
      existing: [{ id: "thr_other", projectId: "proj_eng", sessionId: "session-9" }],
    });
    const started = await start({ world, services: false });
    started.run(["webhook-listener"]);
    await started.deliver(createdEvent(Date.now()));
    const store = started.loaded.store;
    await waitFor(
      () => store.eventCount(),
      (n) => n === 1,
    );
    seedSessionRow(store, {
      sessionId: "session-1",
      eventSeq: 1,
      issueId: "issue-1",
      issueIdentifier: "ENG-42",
      issueTitle: "Fix login redirect",
      teamKey: "ENG",
    });
    store.patchSession(
      "session-1",
      { state: "starting", projectId: "proj_eng", ackAt: Date.now(), startDueAt: Date.now() },
      Date.now(),
    );
    started.run(sessionServices(started.loaded.harness).filter((n) => n !== "webhook-listener"));
    const session = await waitFor(
      () => store.session("session-1"),
      (row) => row?.state === "running",
    );
    expect(session?.threadId).toBe("thr_1");
    expect(world.spawns).toHaveLength(1);
  });

  test(
    "finding 2: a new session's acknowledgement does not wait for other sessions' spawns",
    { timeout: 20_000 },
    async () => {
      let releaseSpawns = () => {};
      const holdSpawn = new Promise<void>((resolve) => {
        releaseSpawns = resolve;
      });
      cleanups.push(() => releaseSpawns());
      const world = threadWorld({ holdSpawn });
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
      releaseSpawns();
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
    await sleep(120);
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
    seedSessionRow(store, {
      sessionId: "session-1",
      eventSeq: 1,
      issueId: "issue-1",
      issueIdentifier: "ENG-42",
      issueTitle: "Fix login redirect",
      teamKey: "ENG",
    });
    // As a restart in the middle of a spawn leaves the row.
    store.patchSession(
      "session-1",
      {
        state: "starting",
        projectId: "proj_eng",
        ackAt: Date.now(),
        startDueAt: Date.now(),
        issueRead: true,
        branchName: "scott/eng-42-fix-login",
      },
      Date.now(),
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
});

describe("session retries, rate limits and status", () => {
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
        seedIndexed(store, 0, { createdAt: now - 60_000 });
        for (let i = 1; i <= 20; i += 1) {
          seedSessionRow(
            store,
            {
              sessionId: `done-${i}`,
              eventSeq: 20_000 + i,
              webhookTimestamp: now,
              issueIdentifier: `OLD-${i}`,
              teamKey: "ENG",
            },
            now - 60_000 + i * 1_000,
          );
          store.patchSession(`done-${i}`, { state: "expired" }, now);
        }
      },
    });
    const out = await readStatusJson(loaded.harness);
    expect(out.sessions.list[0]?.sessionId).toBe("s0");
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
    const linear = agentLinear({
      failSession: { "session-1": ["success-false", "success-false"] },
    });
    const { deliver, world, loaded } = await start({ linear });
    await deliver(createdEvent(Date.now()));
    const out = await waitFor(
      () => status(loaded.harness),
      (s) => world.spawns.length > 0 || (s.sessions.list[0]?.error ?? null) !== null,
    );
    // Still owed (BBP-301): pending, not done and not failed.
    expect(world.spawns).toHaveLength(0);
    expect(out.sessions.list[0]).toMatchObject({ state: "new", pending: ["acknowledgement"] });
    expect(out.sessions.list[0]?.error).toMatch(/success: false/);
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    expect(
      linear.of("session-1").filter((a) => a.content.type === "thought" && notRouting(a)),
    ).toHaveLength(1);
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
    await sleep(400);
    storage.database = database;
    expect(statements).toBeLessThan(15);
  });

  test("finding 18: a session whose acknowledgement Linear refuses shows it pending, not active", async () => {
    const linear = agentLinear({
      failSession: { "session-1": [{ status: 400 }, { status: 400 }] },
    });
    const { deliver, loaded, world } = await start({ linear });
    await deliver(createdEvent(Date.now()));
    const out = await waitFor(
      () => status(loaded.harness),
      (s) => (s.sessions.list[0]?.error ?? null) !== null,
    );
    // BBP-301: a refusal keeps the acknowledgement owed until the stale horizon.
    expect(out.sessions.list[0]).toMatchObject({ state: "new", pending: ["acknowledgement"] });
    expect(out.sessions.list[0]?.error).toMatch(/refused acknowledging/);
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
      const { store } = await restart(started, { now: () => clock.now });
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
      const linear = agentLinear({ failSession: { first: [{ status: 429, retryAfterS: 1 }] } });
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
      await sleep(100);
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
      expect(same!.at - limitedAt).toBeGreaterThanOrEqual(900);
      const callsDuringPause = linear
        .opsNamed("AgentActivityCreate")
        .filter((o) => o.at > limitedAt && o.at < limitedAt + 900)
        .filter(
          (o) =>
            (o.variables.input as { agentSessionId: string }).agentSessionId !== "other-workspace",
        );
      expect(callsDuringPause).toHaveLength(0);
    },
  );

  test(
    "r2 finding 2: an acknowledgement Linear accepted but whose answer was lost still starts the thread",
    { timeout: 20_000 },
    async () => {
      const linear = agentLinear({ fail: { AgentActivityCreate: ["lost"] } });
      const { deliver, loaded, world } = await start({ linear });
      await deliver(createdEvent(Date.now()));
      const session = await waitFor(
        () => loaded.store.session("session-1"),
        (row) => row?.state === "running",
      );
      expect(session?.state).toBe("running");
      expect(world.spawns).toHaveLength(1);
      expect(
        linear
          .of("session-1")
          .filter(notRouting)
          .map((a) => a.content.type),
      ).toEqual(["thought"]);
    },
  );

  test(
    "r2 finding 3: with one token left, the issue read and its move are admitted together",
    { timeout: 20_000 },
    async () => {
      const started = await start({ services: false });
      const { store } = started.loaded;
      let t = Date.now();
      const now = () => t;
      seedSessionRow(
        store,
        {
          sessionId: "s",
          eventSeq: 90,
          issueId: "issue-1",
          issueIdentifier: "ENG-42",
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
    },
  );

  test(
    "r2 finding 10: a refused issue move is recorded, not taken as done",
    { timeout: 20_000 },
    async () => {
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
    },
  );

  test(
    "r2 finding 11: a working session is listed before twenty newer responded ones",
    { timeout: 20_000 },
    async () => {
      const { loaded } = await start({ services: false });
      const store = loaded.store;
      const time = Date.now();
      for (let i = 0; i < 21; i += 1) {
        seedNamed(store, `s${i}`, `t${i}`, time + i);
        store.recordActivity(`s${i}`, i === 0 ? "action" : "response", time + i);
      }
      const out = await readStatusJson(loaded.harness);
      expect(out.sessions.list[0]).toMatchObject({ sessionId: "s0", state: "working" });
    },
  );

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
      await restart(started, {
        beforeServices: (store) => seedSessionRow(store, { sessionId: "fresh", eventSeq: 999 }),
      });
      await sleep(350);
      expect(linear.of("fresh")).toEqual([]);
    },
  );
});

describe("owed writes and rate-gate recovery", () => {
  test("a new session is acknowledged right after an outage of failed responses", async () => {
    const linear = agentLinear();
    const { fetch } = linear;
    let down = true;
    linear.fetch = async (url, init) =>
      down && String(url).includes("graphql")
        ? new Response("bad gateway", { status: 502 })
        : fetch(url, init);
    const clock = { now: Date.now() };
    const { loaded, deliver } = await start({ linear, clock });
    const caller = { experimental_caller: { kind: "plugin", pluginId: "consumer" } } as const;
    const team = { organizationId: "org-1", teamId: crypto.randomUUID() };
    const call = (name: string, input: object) =>
      loaded.harness.behavior.callRpc(name, { ...team, ...input }, caller);
    // Reads, then writes, fail until bb holds both back on its own account.
    const target = { issueId: crypto.randomUUID(), body: "x" };
    for (const [name, input] of [
      ["dataIssue", { id: "A-1" }],
      ["dataCommentCreate", target],
    ] as const)
      for (let refused = false; !refused; clock.now += 1_000)
        refused = JSON.stringify(await call(name, input)).includes("rate_limited");
    for (let n = 0; n < 30; n++, clock.now += 1_000)
      await deliver(createdEvent(clock.now, { sessionId: `down-${n}` }));
    down = false;
    clock.now += 1_000;
    await deliver(createdEvent(clock.now, { sessionId: "after" }));
    await waitFor(
      () => loaded.store.session("after")?.ackAt ?? null,
      (at) => at !== null,
    );
  });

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
    expect(x.linear.opsNamed("AgentActivityCreate").length).toBeLessThan(5);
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

  test("r3 finding 2: a session that owes Linear a write is listed before newer ones", async () => {
    const x = await lanes();
    x.store.patchSession("s", { prUrl: "https://github.com/acme/x/pull/1" }, x.now());
    x.store.recordActivity("s", "response", x.now());
    for (let i = 0; i < 12; i += 1) {
      seedSessionRow(
        x.store,
        { sessionId: `n${i}`, eventSeq: 2 + i, webhookTimestamp: x.now() },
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
});

describe("activity streaming", () => {
  test("a late progress notification skips drained events but keeps environment changes and later replies", async () => {
    const { deliver, world, loaded, linear } = await start();
    world.events.set("thr_1", turnEvents(1, [], "First."));
    await deliver(createdEvent(Date.now()));
    const current = () => loaded.store.session("session-1");
    const drained = await waitFor(
      current,
      (row) => row?.cursorSeq === 3 && row.finalKey === null && row.pumpGen === row.pumpDoneGen,
    );
    const notify = (sequence: number, environmentId = "env_thr_1") =>
      loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
        thread: makeThreadResponse({ id: "thr_1", status: "active", environmentId }),
        sequence,
      });

    const reads = world.eventReads.length;
    await notify(3);
    expect(current()?.pumpGen).toBe(drained!.pumpGen);
    await notify(3, "moved");
    expect(current()?.environmentId).toBe("moved");
    await waitFor(current, (row) => row !== null && row.pumpGen === row.pumpDoneGen);

    // A fresh sequence still wakes the scheduler. Its six lanes should
    // reuse their reads after the first turn, with fresh parameters.
    const prepared = vi.spyOn(loaded.bb.storage.database(), "prepare");
    world.events.set("thr_1", turnEvents(4, [], "Second."));
    await notify(6, "moved");
    await waitFor(
      current,
      (row) => row?.cursorSeq === 6 && row.finalKey === null && row.pumpGen === row.pumpDoneGen,
    );
    expect(world.eventReads.length).toBeGreaterThan(reads);
    expect(
      linear
        .of("session-1")
        .filter((a) => a.content.type === "response")
        .map((a) => a.content.body),
    ).toEqual(["First.", "Second."]);
    expect(
      prepared.mock.calls.filter(([sql]) => /FROM agent_sessions WHERE \w+_due_at [<>]/.test(sql)),
    ).toHaveLength(0);
  });

  test("a real thread's steps stream as activities and its reply posts once, last", async () => {
    const world = threadWorld();
    const { deliver, linear, loaded } = await start({ world });
    await deliver(createdEvent(Date.now()));
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    // The turn runs: its newest step streams.
    world.events.set(
      "thr_1",
      FIXTURE_ROWS.filter((row) => row.seq < 27),
    );
    await loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: 26,
    } as never);
    await waitFor(
      () => linear.of("session-1").filter((a) => a.content.type === "action"),
      (a) => a.length === 1,
    );
    world.events.set("thr_1", FIXTURE_ROWS);
    await loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: 27,
    } as never);
    const posted = await waitFor(
      () => linear.of("session-1"),
      (a) => a.some((row) => row.content.type === "response"),
    );
    // The command, summarised by program name without its output; then the reply.
    expect(posted.at(-2)?.content).toMatchObject({
      type: "action",
      action: "Ran",
      parameter: "git checkout",
      result: expect.stringMatching(/^exit 0/),
    });
    expect(posted.at(-1)?.content).toEqual({
      type: "response",
      body: "Created branch eng-42-fix-login and fixed the login redirect.",
    });
    await loaded.harness.behavior.emitThreadEvent("thread.idle", {
      thread: thread("idle"),
      lastAssistantText: "Created branch eng-42-fix-login and fixed the login redirect.",
    } as never);
    await sleep(150);
    expect(linear.of("session-1").filter((a) => a.content.type === "response")).toHaveLength(1);
    expect(new Set(linear.activities.map((a) => a.id)).size).toBe(linear.activities.length);
  });

  test("no secret in a command, a step or the reply ever reaches Linear", async () => {
    const world = threadWorld();
    const steps = [
      ...commandEvents(2, `curl -H "Authorization: Bearer ${SECRETS.clientSecret}" https://x`),
      ...commandEvents(4, "git status"),
      ...commandEvents(6, "bun test"),
    ];
    world.events.set(
      "thr_1",
      turnEvents(1, steps, `All done; the key was ${SECRETS.webhookSecret}.`),
    );
    const { deliver, linear } = await start({ world });
    await deliver(createdEvent(Date.now()));
    const posted = await waitFor(
      () => linear.of("session-1"),
      (a) => a.some((row) => row.content.type === "response"),
    );
    expect(posted.at(-1)?.content.type).toBe("response");
    expectNoSecret(postedText(linear), Object.values(SECRETS));
  });

  test("a failed turn posts its error once, though bb also reports the thread failed", async () => {
    const world = threadWorld();
    const { deliver, linear, loaded } = await start({ world });
    await deliver(createdEvent(Date.now()));
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    world.events.set("thr_1", [
      { seq: 1, type: "turn/started", data: {} },
      {
        seq: 2,
        type: "turn/completed",
        data: { status: "failed", error: { message: "model overloaded" } },
      },
    ]);
    await loaded.harness.behavior.emitThreadEvent("thread.failed", {
      thread: thread("error"),
      error: "model overloaded",
    } as never);
    const posted = await waitFor(
      () => linear.of("session-1").filter((a) => a.content.type === "error"),
      (a) => a.length === 1,
    );
    expect(posted[0]?.content.body).toMatch(/hit an error/);
    await sleep(150);
    expect(linear.of("session-1").filter((a) => a.content.type === "error")).toHaveLength(1);
  });

  test(
    "a thread that failed before its first turn posts an error",
    { timeout: 15_000 },
    async () => {
      const world = threadWorld();
      const { deliver, linear, loaded } = await start({ world });
      await deliver(createdEvent(Date.now()));
      // bb reports the failure once the plugin has the thread, and its status says so.
      await waitFor(
        () => loaded.store.session("session-1")?.state,
        (state) => state === "running",
      );
      world.status.set("thr_1", "error");
      await loaded.harness.behavior.emitThreadEvent("thread.failed", {
        thread: thread("error"),
        error: "provider failed to launch",
      } as never);
      const [error] = await waitFor(
        () => linear.of("session-1").filter((a) => a.content.type === "error"),
        (a) => a.length === 1,
      );
      expect(error?.content.body).toMatch(/hit an error/);
    },
  );

  test("after a restart, a turn that ended while bb was down gets its response, once", async () => {
    const world = threadWorld();
    const started = await start({ world });
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => started.linear.opsNamed("IssueMove").length,
      (n) => n === 1,
    );
    // The turn runs and ends with no bb event reaching the plugin.
    world.events.set(
      "thr_1",
      turnEvents(1, commandEvents(2, "git status"), "Finished while you were away."),
    );
    await restart(started);
    const posted = await waitFor(
      () => started.linear.of("session-1").filter((a) => a.content.type === "response"),
      (a) => a.length === 1,
    );
    expect(posted[0]?.content.body).toBe("Finished while you were away.");
    await sleep(150);
    expect(
      started.linear.of("session-1").filter((a) => a.content.type === "response"),
    ).toHaveLength(1);
  });

  test("a thread archived while bb was down ends its session on restart", async () => {
    const world = threadWorld();
    const started = await start({ world });
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    world.archived.add("thr_1");
    const reloaded = await restart(started);
    await waitFor(
      () => reloaded.store.session("session-1")?.state,
      (state) => state === "ended",
    );
  });

  test("finding 1: a command posts its program names, never its arguments", async () => {
    const commands = [
      "curl -u admin:hunter2pass https://api.example.com/x",
      "mysql -pS3cretPassw0rd shop",
      "DEPLOY_KEY=k3yvalue123456 bun test",
      "curl -H 'Cookie: session=c00kieValue99' https://x.example.com",
      "/bin/bash -lc 'PGPASSWORD=pgpass777 psql -h db.internal'",
    ];
    const world = threadWorld();
    // Each running session's thread runs one of the commands; its step streams.
    commands.forEach((command, i) => {
      world.events.set(`thr_s${i}`, [
        { seq: 1, type: "turn/started", data: {} },
        ...commandEvents(2, command),
      ]);
    });
    const { linear } = await start({
      world,
      before: ({ store }) => commands.forEach((_, i) => seedIndexed(store, i)),
    });
    await waitFor(
      () => linear.activities.filter((a) => a.content.type === "action").length,
      (n) => n === commands.length,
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
    "finding 5: a failed event read or a long turn still posts the response once, last",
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
        idleEvent("thr_1", "Short turn done."),
      );
      await deliver(createdEvent(Date.now(), { sessionId: "long" }));
      await waitFor(
        () => world.spawns.length,
        (n) => n === 2,
      );
      await loaded.harness.behavior.emitThreadEvent(
        "thread.idle",
        idleEvent("thr_2", "Long turn done."),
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
        await sleep(120);
        const after = linear.of(session).filter((a) => a.content.type !== "thought");
        expect(after.filter((a) => a.content.type === "response")).toHaveLength(1);
        expect(after.at(-1)!.content).toMatchObject({ type: "response", body: reply });
        expect(posted.length).toBeGreaterThan(0);
      }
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
            seedIndexed(store, i, { createdAt: now - (501 - i) * 1_000 });
        },
      });
      await waitFor(
        () => world.eventReads.length,
        (n) => n > 0,
      );
      await loaded.harness.behavior.emitThreadEvent(
        "thread.idle",
        idleEvent("thr_s0", "The oldest session's reply."),
      );
      const [reply] = await waitFor(
        () => linear.of("s0").filter((a) => a.content.type === "response"),
        (a) => a.length === 1,
        20_000,
      );
      expect(reply!.content.body).toBe("The oldest session's reply.");
    },
  );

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
            seedIndexed(store, i, {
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
      await loaded.harness.behavior.emitThreadEvent("thread.idle", idleEvent("thr_s5"));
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

  test("finding 16: one session's slow event read does not hold another session's response", async () => {
    let release = () => {};
    const world = threadWorld();
    world.holdEvents.set("thr_s0", new Promise<void>((resolve) => (release = resolve)));
    cleanups.push(() => release());
    world.events.set("thr_s1", turnEvents(1, [], "The other session's reply."));
    const { linear, loaded } = await start({
      world,
      before: ({ store }) => {
        seedIndexed(store, 0, { createdAt: Date.now() - 2_000 });
        seedIndexed(store, 1, { createdAt: Date.now() - 1_000 });
      },
    });
    await waitFor(
      () => world.eventReads.includes("thr_s0"),
      (read) => read,
    );
    await loaded.harness.behavior.emitThreadEvent(
      "thread.idle",
      idleEvent("thr_s1", "The other session's reply."),
    );
    const [reply] = await waitFor(
      () => linear.of("s1").filter((a) => a.content.type === "response"),
      (a) => a.length === 1,
      4_000,
    );
    expect(reply!.content.body).toBe("The other session's reply.");
  });

  test(
    "r2 finding 1: a turn that ends while a step's post is in flight still gets its response",
    { timeout: 20_000 },
    async () => {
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
      await loaded.harness.behavior.emitThreadEvent("thread.idle", idleEvent("thr_1"));
      release();
      const replied = await waitFor(
        () => responses(linear),
        (r) => r.length === 1,
      );
      expect(replied).toEqual(["Final reply"]);
    },
  );

  test(
    "r2 finding 5: a nested turn's end publishes nothing; the root turn answers with its own message",
    { timeout: 20_000 },
    async () => {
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
      await sleep(180);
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
      await loaded.harness.behavior.emitThreadEvent("thread.idle", idleEvent("thr_1"));
      await waitFor(
        () => responses(linear),
        (r) => r.length > 0,
      );
      await sleep(120);
      expect(responses(linear)).toEqual(["root answer"]);
    },
  );

  test(
    "r2 finding 5: a turn without a message never borrows another turn's answer",
    { timeout: 20_000 },
    async () => {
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
    },
  );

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
      seedNamed(loaded.store, "arch", "thr_archived");
      run();
      await waitFor(
        () => loaded.store.session("arch")?.state,
        (state) => state === "ended",
        12_000,
      );
      expect(responses(linear, "arch")).toEqual(["finished before archive"]);
    },
  );

  test(
    "r2 finding 9: one session's refused PR link does not hold another session's",
    { timeout: 20_000 },
    async () => {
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
        seedNamed(loaded.store, id, id);
        world.prs.set(`env_${id}`, { number: 1, url: `https://github.com/acme/${id}/pull/1` });
      }
      run();
      await waitFor(
        () => refused,
        (n) => n >= 1,
      );
      const prUrl = await waitFor(
        () => loaded.store.session("good")?.prUrl ?? null,
        (url) => url !== null,
      );
      expect(prUrl).toBe("https://github.com/acme/good/pull/1");
    },
  );

  test(
    "r2 finding 14: new thread events do not cut a final response's retry wait short",
    { timeout: 20_000 },
    async () => {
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
      for (let i = 0; i < 3; i += 1) {
        await loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
          thread: makeThreadResponse({ id: "thr_1", status: "active", environmentId: "env_thr_1" }),
          sequence: 10 + i,
        } as never);
        await sleep(50);
      }
      expect(responsePosts).toBe(1);
      await waitFor(
        () => responses(linear),
        (r) => r.length === 1,
      );
    },
  );
});

describe("mirror recovery and pull request links", () => {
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

  test("r3b finding 4: every pull request one lookup finds is recorded before the first link", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    cleanups.push(() => release());
    const x = await lanes({ fail: { AgentSessionUpdate: [{ hold: held }] } });
    seedSessionRow(x.store, { sessionId: "s2", eventSeq: 2 }, x.now());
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

describe("BBP-369 #3: credentials in bb's base URL never reach Linear", () => {
  const USERINFO = "linkuser:hunter22-link";
  const linkedUrls = (started: Started) =>
    started.linear
      .opsNamed("AgentSessionUpdate")
      .flatMap(
        (op) =>
          (op.variables.input as { addedExternalUrls?: Array<{ url: string }> })
            .addedExternalUrls ?? [],
      )
      .map((link) => link.url);

  test("the base URL setting refuses userinfo", async () => {
    const schema = settingsDescriptors.oauthRedirectBaseUrl.experimental_schema["~standard"];
    const refused = await schema.validate(`https://${USERINFO}@bb.example.com`);
    expect(JSON.stringify(refused)).toMatch(/credentials/);
    const user = await schema.validate("https://linkuser@bb.example.com");
    expect("issues" in user && user.issues?.length).toBeTruthy();
    expect(await schema.validate("https://bb.example.com")).toEqual({
      value: "https://bb.example.com",
    });
  });

  for (const [name, options] of [
    [
      "bb's own app URL",
      { settings: { oauthRedirectBaseUrl: "" }, appUrl: `https://${USERINFO}@bb.example.net` },
    ],
    [
      "a stored setting from before it was checked",
      { settings: { oauthRedirectBaseUrl: `https://${USERINFO}@bb.example.net/` } },
    ],
  ] as const) {
    test(`the thread link drops userinfo from ${name}`, async () => {
      const started = await start(options);
      await started.deliver(createdEvent(Date.now()));
      const urls = await waitFor(
        () => linkedUrls(started),
        (u) => u.length === 1,
      );
      expect(urls[0]).toMatch(/^https:\/\/bb\.example\.net\/projects\/proj_eng\/threads\/thr_/);
      expect(JSON.stringify(started.linear.ops)).not.toContain("hunter22");
      expect(started.loaded.store.session("session-1")!.threadUrl).not.toContain("hunter22");
    });
  }

  test("a session row stored with userinfo in its thread URL publishes neither link nor notice with it", async () => {
    const world = threadWorld();
    world.events.set("thr_bb", turnEvents(1, [], "old"));
    const stored = `https://${USERINFO}@bb.example.com/projects/proj_1/threads/thr_bb`;
    // Recorded before the plugin runs, as an earlier version wrote it.
    const started = await start({
      world,
      before: (loaded) => {
        seedOutboundSession(loaded.store, {
          sessionId: "sess-old",
          threadId: "thr_bb",
          threadUrl: stored,
          cursorSeq: 3,
          now: Date.now(),
        });
        // A question notice an earlier version owed, with the URL in its text.
        loaded.store.oweReply(
          "sess-old",
          final("ask:pint_old", {
            type: "elicitation",
            // Unnormalized, with a literal @ inside its password.
            body: `bb's thread is waiting for an answer to a question. Answer it in bb: ${stored.replace("hunter22-link", "hunter22@tail-secret")}.`,
          }),
          Date.now(),
        );
      },
    });
    const urls = await waitFor(
      () => linkedUrls(started),
      (u) => u.length === 1,
    );
    expect(urls[0]).toBe("https://bb.example.com/projects/proj_1/threads/thr_bb");
    const [owed] = await waitFor(
      () => started.linear.of("sess-old").filter((a) => a.content.type === "elicitation"),
      (a) => a.length === 1,
    );
    expect(owed!.content.body).toContain("https://bb.example.com/projects/proj_1/threads/thr_bb");
    const notice = questionNotice(
      { id: "pint_1", threadId: "thr_bb", payload: { kind: "user_question" } } as never,
      stored,
    );
    expect(notice.body).not.toContain("hunter22");
    expect(notice.body).toContain("https://bb.example.com/projects/proj_1/threads/thr_bb");
    expect(JSON.stringify(started.linear.ops)).not.toContain("hunter22");
    expect(JSON.stringify(started.linear.ops)).not.toContain("tail-secret");
  });

  test("review 5: a URL with a literal @ in its password loses the whole userinfo", () => {
    expect(
      withoutUrlCredentials(
        "Answer it in bb: https://linkuser:hunter22@tail-secret@bb.example.com/projects/p/threads/t.",
      ),
    ).toBe("Answer it in bb: https://bb.example.com/projects/p/threads/t.");
    expect(withoutUrlCredentials("see https://bb.example.com/a@b and http://x/y")).toBe(
      "see https://bb.example.com/a@b and http://x/y",
    );
  });
});
