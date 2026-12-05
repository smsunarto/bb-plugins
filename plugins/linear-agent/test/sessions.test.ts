import { readFileSync } from "node:fs";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, test } from "vitest";
import type { readStatus } from "../src/server/cli.ts";
import { linearAgentPlugin } from "../src/server/server.ts";
import { openStore } from "../src/server/store.ts";
import { fakeLinear, loadPlugin, SECRETS, seedInstall, sign } from "./fixtures.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (disposers.length > 0) await disposers.pop()?.();
});

/** Events a real thread on the bb test instance produced: reasoning, one command, a reply. */
const FIXTURE_ROWS = JSON.parse(
  readFileSync(new URL("./thread-events.fixture.json", import.meta.url), "utf8"),
) as Array<{ seq: number; type: string; data: unknown }>;

const realClock = {
  get now() {
    return Date.now();
  },
};

interface Activity {
  id: string;
  agentSessionId: string;
  content: Record<string, unknown>;
  ephemeral?: boolean;
}

/** A fake Linear that answers the agent operations and records them in order. */
function agentLinear(options: { issueState?: string; failActivities?: number } = {}) {
  const ops: Array<{ op: string; variables: Record<string, unknown> }> = [];
  const activities: Activity[] = [];
  let failures = options.failActivities ?? 0;
  const linear = fakeLinear({
    graphql: ({ query, variables }) => {
      const op = /(?:query|mutation) (\w+)/.exec(query)?.[1] ?? "unknown";
      ops.push({ op, variables });
      switch (op) {
        case "AgentActivityCreate":
          if (failures > 0) {
            failures -= 1;
            return { status: 503, body: {} };
          }
          activities.push(variables.input as Activity);
          return { body: { data: { agentActivityCreate: { success: true } } } };
        case "AgentSessionUpdate":
          return { body: { data: { agentSessionUpdate: { success: true } } } };
        case "IssueStart":
          return {
            body: {
              data: {
                issue: {
                  id: "issue-1",
                  identifier: "ENG-42",
                  branchName: "scott/eng-42-fix-login",
                  state: { id: "state-now", type: options.issueState ?? "backlog" },
                  team: {
                    id: "team-1",
                    key: "ENG",
                    states: {
                      nodes: [
                        { id: "state-review", name: "In Review", position: 3 },
                        { id: "state-progress", name: "In Progress", position: 1 },
                      ],
                    },
                  },
                },
              },
            },
          };
        case "IssueMove":
          return { body: { data: { issueUpdate: { success: true } } } };
        default:
          return { status: 400, body: { errors: [{ message: `unexpected ${op}` }] } };
      }
    },
  });
  return {
    ...linear,
    ops,
    activities,
    opsNamed: (name: string) => ops.filter((o) => o.op === name),
  };
}

function createdEvent(
  timestamp: number,
  overrides: { sessionId?: string; teamKey?: string; guidance?: unknown } = {},
) {
  return JSON.stringify({
    type: "AgentSessionEvent",
    action: "created",
    organizationId: "org-1",
    oauthClientId: "client-123",
    appUserId: "app-user-1",
    createdAt: new Date(timestamp).toISOString(),
    webhookTimestamp: timestamp,
    webhookId: "webhook-1",
    agentSession: {
      id: overrides.sessionId ?? "session-1",
      issueId: "issue-1",
      status: "pending",
      url: "https://linear.app/acme/session/abc",
      issue: {
        id: "issue-1",
        identifier: "ENG-42",
        title: "Fix login redirect",
        url: "https://linear.app/acme/issue/ENG-42",
        team: { id: "team-1", key: overrides.teamKey ?? "ENG", name: "Engineering" },
      },
    },
    promptContext:
      '<issue identifier="ENG-42"><title>Fix login redirect</title><description>Users land on /404.</description></issue>',
    guidance: overrides.guidance ?? [
      {
        body: "Open PRs as drafts.",
        origin: { type: "Team", team: { key: "ENG", name: "Engineering" } },
      },
      { body: "Write tests.", origin: { type: "Organization" } },
    ],
  });
}

interface ThreadWorld {
  rows: Array<{ seq: number; type: string; data: unknown }>;
  status: "active" | "idle" | "error";
  spawns: Array<Record<string, unknown>>;
  pr: { number: number; url: string } | null;
  /** Threads bb already holds, as an interrupted spawn leaves them. */
  existing?: Array<{ id: string; projectId: string; sessionId: string }>;
}

function threadSdk(world: ThreadWorld) {
  return {
    threads: {
      spawn: async (args: Record<string, unknown>) => {
        world.spawns.push(args);
        return makeThreadResponse({
          id: `thr_${world.spawns.length}`,
          projectId: args.projectId as string,
          environmentId: "env_1",
          status: "active",
        });
      },
      events: {
        list: async (args: { afterSeq?: string; limit?: string }) => {
          // As bb 0.51 does.
          if (Number(args.limit ?? 100) > 100) {
            throw new Error("HTTP 400: Thread event limit cannot exceed 100");
          }
          return world.rows
            .filter((row) => row.seq > Number(args.afterSeq ?? 0))
            .slice(0, Number(args.limit ?? 100));
        },
      },
      output: async () => ({ output: "fallback output" }),
      get: async (args: { threadId: string }) =>
        makeThreadResponse({ id: args.threadId, status: world.status, environmentId: "env_1" }),
      list: async (args: { projectId: string }) =>
        (world.existing ?? [])
          .filter((thread) => thread.projectId === args.projectId)
          .map((thread) =>
            makeThreadResponse({
              id: thread.id,
              projectId: thread.projectId,
              environmentId: "env_1",
              status: "active",
            }),
          ),
      experimental_listPluginMetadata: async (args: { threadIds: string[] }) => ({
        threads: (world.existing ?? [])
          .filter((thread) => args.threadIds.includes(thread.id))
          .map((thread) => ({
            threadId: thread.id,
            metadata: { linearAgentSessionId: thread.sessionId },
          })),
      }),
    },
    projects: {
      get: async (args: { projectId: string }) => ({
        id: args.projectId,
        sources: [
          { id: "src_other", hostId: "host_other", isDefault: false },
          { id: "src_main", hostId: "host_main", isDefault: true },
        ],
      }),
    },
    plugins: {
      callRpc: async () =>
        world.pr
          ? {
              env_1: {
                outcome: "available",
                pullRequest: { ...world.pr, title: "Fix login" },
              },
            }
          : { env_1: { outcome: "absent" } },
    },
  };
}

const SETTINGS = { defaultProject: "proj_default", projectMap: "ENG=proj_eng\nOPS=proj_ops" };

type Loaded = Awaited<ReturnType<typeof loadPlugin>>;
type Status = Awaited<ReturnType<typeof readStatus>>;

async function status(harness: Loaded["harness"]): Promise<Status> {
  return JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout) as Status;
}

async function waitFor<T>(read: () => T | Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < 400 && !done(value); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 15));
    value = await read();
  }
  if (!done(value)) throw new Error(`condition not met: ${JSON.stringify(value)?.slice(0, 2000)}`);
  return value;
}

const SERVICES = ["webhook-listener", "session-worker", "session-mirror"];

/** Loads the plugin with an installed workspace and runs `services`. */
async function start(
  options: {
    world?: Partial<ThreadWorld>;
    linear?: ReturnType<typeof agentLinear>;
    services?: string[];
    settings?: Record<string, string | number>;
  } = {},
) {
  const world: ThreadWorld = { rows: [], status: "active", spawns: [], pr: null, ...options.world };
  const linear = options.linear ?? agentLinear();
  const loaded = await loadPlugin({
    fetch: linear.fetch,
    clock: realClock,
    settings: { ...SETTINGS, ...options.settings },
    sdk: threadSdk(world) as never,
  });
  seedInstall(loaded.store, { expiresAt: Date.now() + 24 * 60 * 60_000 }, Date.now());
  const running = new Map<string, ReturnType<Loaded["harness"]["behavior"]["runService"]>>();
  const run = (name: string) => running.set(name, loaded.harness.behavior.runService(name));
  for (const name of options.services ?? SERVICES) run(name);
  disposers.push(async () => {
    for (const service of running.values()) service.controller.abort();
    await Promise.allSettled([...running.values()].map((service) => service.done));
    await loaded.harness.lifecycle.dispose();
  });
  const port = (
    await waitFor(
      () => status(loaded.harness),
      (s) => s.listener.state === "listening",
    )
  ).listener as { port: number };
  const deliver = (body: string, delivery: string = crypto.randomUUID()) =>
    fetch(`http://127.0.0.1:${port.port}/linear/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "linear-signature": sign(body),
        "linear-delivery": delivery,
        "linear-event": "AgentSessionEvent",
      },
      body,
    });
  return { ...loaded, world, linear, deliver, run };
}

const contentTypes = (activities: Activity[]) => activities.map((a) => a.content.type);

describe("session start", () => {
  test("a created event is acknowledged from the event log, not in the HTTP handler", async () => {
    const { deliver, linear, store, harness, run } = await start({
      services: ["webhook-listener"],
    });
    const sent = Date.now();
    const response = await deliver(createdEvent(sent));
    expect(response.status).toBe(200);
    // The handler only logged it: nothing went to Linear, and it waits in the log.
    expect(linear.ops).toEqual([]);
    expect(store.pendingEvents(Date.now(), 10).map((e) => e.action)).toEqual(["created"]);

    run("session-worker");
    run("session-mirror");
    const [ack] = await waitFor(
      () => linear.activities,
      (a) => a.length >= 1,
    );
    expect(ack).toMatchObject({
      agentSessionId: "session-1",
      content: { type: "thought", body: "Starting a bb thread to work on ENG-42." },
    });
    expect(linear.ops[0]?.op).toBe("AgentActivityCreate");
    const shown = await waitFor(
      () => status(harness),
      (s) => s.sessions.ackLagMs.last !== null,
    );
    // Linear's budget for the first activity is 10 s from its signed send time.
    expect(shown.sessions.ackLagMs.last).toBeGreaterThanOrEqual(0);
    expect(shown.sessions.ackLagMs.last).toBeLessThan(10_000);
    expect(store.pendingEvents(Date.now(), 10)).toEqual([]);
  });

  test("spawns one worktree thread in the team's project, links it, and starts the issue", async () => {
    const { deliver, linear, world, harness, store } = await start();
    await deliver(createdEvent(Date.now()));
    await waitFor(
      () => linear.opsNamed("IssueMove").length,
      (n) => n === 1,
    );
    expect(world.spawns).toHaveLength(1);
    const spawn = world.spawns[0]!;
    expect(spawn).toMatchObject({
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
    const prompt = spawn.prompt as string;
    expect(prompt).toContain("`scott/eng-42-fix-login`");
    expect(prompt).toContain("<description>Users land on /404.</description>");
    expect(prompt).toMatch(
      /team Engineering">\nOpen PRs as drafts\.[\s\S]*workspace">\nWrite tests\./,
    );

    // The thread link replaces the session's links; the issue moves to the first started state.
    expect(linear.opsNamed("AgentSessionUpdate")[0]?.variables).toEqual({
      id: "session-1",
      input: {
        externalUrls: [
          { label: "bb thread", url: "https://bb.example.com/projects/proj_eng/threads/thr_1" },
        ],
      },
    });
    expect(linear.opsNamed("IssueMove")[0]?.variables).toEqual({
      id: "issue-1",
      stateId: "state-progress",
    });
    const order = linear.ops.map((o) => o.op);
    expect(order.indexOf("AgentActivityCreate")).toBe(0);

    const row = store.session("session-1");
    expect(row).toMatchObject({
      state: "running",
      threadId: "thr_1",
      environmentId: "env_1",
      projectId: "proj_eng",
      linksSet: true,
      issueChecked: true,
    });
    const shown = await status(harness);
    expect(shown.sessions.list[0]).toMatchObject({
      issue: "ENG-42",
      threadId: "thr_1",
      state: "working",
      lastActivity: "thought",
    });
    expect(shown.sessions.list[0]?.lastActivityAt).toEqual(expect.any(String));
  });

  test("an unmapped team uses the default project; an issue already started stays where it is", async () => {
    const linear = agentLinear({ issueState: "started" });
    const { deliver, world, store } = await start({ linear });
    await deliver(createdEvent(Date.now(), { teamKey: "DES" }));
    await waitFor(
      () => store.session("session-1")?.issueChecked,
      (done) => done === true,
    );
    expect(world.spawns[0]?.projectId).toBe("proj_default");
    expect(linear.opsNamed("IssueMove")).toEqual([]);
  });

  test("with no project for the team, the session gets an error and no thread", async () => {
    const { deliver, linear, world, store } = await start({
      settings: { defaultProject: "", projectMap: "" },
    });
    await deliver(createdEvent(Date.now()));
    await waitFor(
      () => store.session("session-1")?.state,
      (state) => state === "failed",
    );
    expect(world.spawns).toEqual([]);
    expect(contentTypes(linear.activities)).toEqual(["thought", "error"]);
    expect(linear.activities[1]?.content.body).toContain("no project for Linear team ENG");
  });

  test("duplicate, replayed and re-signed created events never spawn twice, across a restart", async () => {
    const { deliver, world, store, harness, linear } = await start();
    const sent = Date.now();
    // Two copies at once: different delivery ids and bodies (Linear re-signed one).
    await Promise.all([
      deliver(createdEvent(sent), "delivery-a"),
      deliver(createdEvent(sent + 1), "delivery-b"),
    ]);
    await waitFor(
      () => store.session("session-1")?.issueChecked,
      (done) => done === true,
    );
    await waitFor(
      () => store.pendingEvents(Date.now(), 10).length,
      (n) => n === 0,
    );
    expect(world.spawns).toHaveLength(1);

    // bb restarts; a Hookdeck replay of the same session arrives afterwards.
    const reloaded = await harness.lifecycle.reload(
      linearAgentPlugin({ fetch: linear.fetch, now: () => Date.now() }),
    );
    const services = SERVICES.map((name) => reloaded.harness.behavior.runService(name));
    disposers.push(async () => {
      for (const service of services) service.controller.abort();
      await Promise.allSettled(services.map((service) => service.done));
    });
    const store2 = openStore(reloaded.bb.storage);
    const after = await waitFor(
      () => status(reloaded.harness),
      (s) => s.listener.state === "listening",
    );
    const port = (after.listener as { port: number }).port;
    const body = createdEvent(sent + 2);
    await fetch(`http://127.0.0.1:${port}/linear/webhook`, {
      method: "POST",
      headers: { "linear-signature": sign(body), "linear-delivery": "delivery-c" },
      body,
    });
    await waitFor(
      () => store2.eventCount() * 10 + store2.pendingEvents(Date.now(), 10).length,
      (n) => n === 30,
    );
    expect(world.spawns).toHaveLength(1);
    expect(store2.session("session-1")?.threadId).toBe("thr_1");
    // One acknowledgement, not one per copy.
    expect(linear.activities.filter((a) => a.content.type === "thought")).toHaveLength(1);
  });

  // bb stopped between claiming the session and recording the thread spawn returned.
  async function interruptedSpawn(existing: ThreadWorld["existing"]) {
    const started = await start({ services: ["webhook-listener"], world: { existing } });
    await started.deliver(createdEvent(Date.now()));
    const [event] = await waitFor(
      () => started.store.pendingEvents(Date.now(), 10),
      (rows) => rows.length === 1,
    );
    started.store.insertSession(
      {
        sessionId: "session-1",
        organizationId: "org-1",
        eventSeq: event!.seq,
        webhookTimestamp: Date.now(),
        issueId: "issue-1",
        issueIdentifier: "ENG-42",
        issueTitle: "Fix login redirect",
        teamKey: "ENG",
        sessionUrl: null,
      },
      Date.now(),
    );
    started.store.patchSession(
      "session-1",
      { state: "starting", projectId: "proj_eng" },
      Date.now(),
    );
    started.run("session-worker");
    started.run("session-mirror");
    return started;
  }

  test("a restart mid-spawn adopts the thread bb already made instead of spawning again", async () => {
    const { world, store } = await interruptedSpawn([
      { id: "thr_other", projectId: "proj_eng", sessionId: "session-9" },
      { id: "thr_made", projectId: "proj_eng", sessionId: "session-1" },
    ]);
    const session = await waitFor(
      () => store.session("session-1"),
      (row) => row?.state === "running",
    );
    expect(session?.threadId).toBe("thr_made");
    expect(world.spawns).toHaveLength(0);
  });

  test("a restart mid-spawn whose spawn never reached bb spawns exactly once", async () => {
    const { world, store } = await interruptedSpawn([
      { id: "thr_other", projectId: "proj_eng", sessionId: "session-9" },
    ]);
    const session = await waitFor(
      () => store.session("session-1"),
      (row) => row?.state === "running",
    );
    expect(session?.threadId).toBe("thr_1");
    expect(world.spawns).toHaveLength(1);
    expect(world.spawns[0]?.projectId).toBe("proj_eng");
  });

  test("a session processed after Linear's 30-minute stale horizon gets an error, not a thread", async () => {
    const { deliver, linear, world, store } = await start();
    await deliver(createdEvent(Date.now() - 31 * 60_000));
    await waitFor(
      () => store.session("session-1")?.state,
      (state) => state === "expired",
    );
    expect(world.spawns).toEqual([]);
    expect(contentTypes(linear.activities)).toEqual(["error"]);
    expect(linear.activities[0]?.content.body).toMatch(/31 minutes after it was sent/);
  });

  test("a Linear outage defers the event and retries it", { timeout: 15_000 }, async () => {
    const linear = agentLinear({ failActivities: 1 });
    const { deliver, store } = await start({ linear });
    await deliver(createdEvent(Date.now()));
    await waitFor(
      () => store.session("session-1")?.state,
      (state) => state === "running",
    );
    expect(linear.activities[0]?.content.type).toBe("thought");
  });
});

describe("activity streaming", () => {
  async function running(world: Partial<ThreadWorld> = {}) {
    const started = await start({ world });
    await started.deliver(createdEvent(Date.now()));
    await waitFor(
      () => started.store.session("session-1")?.issueChecked,
      (done) => done === true,
    );
    return started;
  }

  const thread = (status: "active" | "idle" | "error" = "active") =>
    makeThreadResponse({ id: "thr_1", status, environmentId: "env_1" });

  test("the thread's steps stream as activities and its reply posts once as the response", async () => {
    const { harness, linear, world, store } = await running();
    world.rows.push(...FIXTURE_ROWS);
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: 27,
    });
    await waitFor(
      () => linear.activities.length,
      (n) => n >= 2,
    );
    // The reasoning, the command starting and the command done coalesce into one post:
    // the completed command, summarised without its output.
    expect(linear.activities[1]).toMatchObject({
      content: {
        type: "action",
        action: "Ran",
        parameter: "git checkout -b eng-42-fix-login",
        result: "exit 0",
      },
    });
    expect(JSON.stringify(linear.activities)).not.toContain("Switched to a new branch");

    world.status = "idle";
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: thread("idle"),
      lastAssistantText: "Created branch eng-42-fix-login and fixed the login redirect.",
    });
    await harness.behavior.emitThreadEvent("thread.idle", {
      thread: thread("idle"),
      lastAssistantText: "Created branch eng-42-fix-login and fixed the login redirect.",
    });
    await waitFor(
      () => store.session("session-1")?.answeredSeq,
      (seq) => seq === 27,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(contentTypes(linear.activities)).toEqual(["thought", "action", "response"]);
    expect(linear.activities[2]?.content.body).toBe(
      "Created branch eng-42-fix-login and fixed the login redirect.",
    );
    const shown = await status(harness);
    expect(shown.sessions.list[0]).toMatchObject({ state: "responded", lastActivity: "response" });
  });

  test("many steps between two posts coalesce into one action; secrets never leave", async () => {
    const { harness, linear, world } = await running();
    const commands = [
      "npm test",
      `curl -H "Authorization: Bearer ${SECRETS.webhookSecret}" https://api.example.com`,
      "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 gh pr create",
    ];
    let seq = 100;
    for (const command of commands) {
      seq += 1;
      world.rows.push({
        seq,
        type: "item/completed",
        data: {
          item: {
            type: "commandExecution",
            id: `c${seq}`,
            command,
            status: "completed",
            exitCode: 0,
            approvalStatus: null,
            cwd: "/w",
          },
        },
      });
    }
    await harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: seq,
    });
    const [, steps] = await waitFor(
      () => linear.activities,
      (a) => a.length >= 2,
    );
    expect(steps?.content).toMatchObject({ type: "action", action: "Ran 3 steps" });
    const posted = JSON.stringify(linear.activities);
    expect(posted).not.toContain(SECRETS.webhookSecret);
    expect(posted).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(posted).toContain("npm test");
  });

  test("a failed thread posts an error", async () => {
    const { harness, linear, world } = await running();
    world.rows.push(...FIXTURE_ROWS.slice(0, 18));
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: thread("error"),
      error: "provider crashed",
    });
    await waitFor(
      () => contentTypes(linear.activities),
      (types) => types.includes("error"),
    );
    expect(linear.activities.at(-1)?.content.body).toBe(
      "bb's thread stopped with an error: provider crashed",
    );
  });

  test(
    "the PR link joins the session's links as soon as the environment has one",
    { timeout: 15_000 },
    async () => {
      const { linear, world, store } = await running({
        pr: { number: 7, url: "https://github.com/acme/app/pull/7" },
      });
      await waitFor(
        () => store.session("session-1")?.prUrl,
        (url) => url === "https://github.com/acme/app/pull/7",
      );
      expect(linear.opsNamed("AgentSessionUpdate").at(-1)?.variables).toEqual({
        id: "session-1",
        input: {
          addedExternalUrls: [
            { label: "Pull request #7", url: "https://github.com/acme/app/pull/7" },
          ],
        },
      });
      expect(world.spawns).toHaveLength(1);
    },
  );

  test("after a restart, a turn that ended while bb was down still gets its response, once", async () => {
    const { harness, linear, world, store } = await running();
    // The thread worked and went idle while the plugin was not loaded.
    world.rows.push(...FIXTURE_ROWS);
    world.status = "idle";
    let current = harness;
    const reload = async () => {
      const reloaded = await current.lifecycle.reload(
        linearAgentPlugin({ fetch: linear.fetch, now: () => Date.now() }),
      );
      current = reloaded.harness;
      const services = SERVICES.map((name) => reloaded.harness.behavior.runService(name));
      disposers.push(async () => {
        for (const service of services) service.controller.abort();
        await Promise.allSettled(services.map((service) => service.done));
      });
      return openStore(reloaded.bb.storage);
    };
    expect(store.session("session-1")?.answeredSeq).toBe(0);
    const reloadedStore = await reload();
    await waitFor(
      () => reloadedStore.session("session-1")?.answeredSeq,
      (seq) => seq === 27,
    );
    expect(contentTypes(linear.activities).filter((t) => t === "response")).toHaveLength(1);
    expect(linear.activities.at(-1)?.content.body).toBe("fallback output");
    await reload();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(contentTypes(linear.activities).filter((t) => t === "response")).toHaveLength(1);
  });
});
