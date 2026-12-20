import { readFileSync } from "node:fs";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, test, vi } from "vitest";
import { final } from "../src/server/activities.ts";
import { questionNotice } from "../src/server/conversation.ts";
import { linearAgentPlugin } from "../src/server/server.ts";
import { settingsDescriptors, withoutUrlCredentials } from "../src/server/settings.ts";
import { openStore } from "../src/server/store.ts";
import { SECRETS, sign } from "./fixtures.ts";
import {
  agentLinear,
  commandEvents,
  createdEvent,
  type EventRow,
  expectNoSecret,
  postedText,
  sessionServices,
  sleep,
  type Started,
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

/** Restarts the plugin on the same store, as a bb reload does, and runs its services. */
async function restart(started: Started) {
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
  return { ...reloaded, store: openStore(reloaded.bb.storage) };
}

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
      async () =>
        (
          JSON.parse(
            (await started.loaded.harness.behavior.runCli(["status", "--json"])).stdout,
          ) as { sessions: { ackLagMs: { last: number | null } } }
        ).sessions.ackLagMs.last,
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
    await sleep(200);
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
    const body = createdEvent(sent + 2);
    await fetch(`http://127.0.0.1:${after.listener.port}/linear/webhook`, {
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
    await sleep(300);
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
    store.insertSession(
      {
        sessionId: "session-1",
        organizationId: "org-1",
        eventSeq: 1,
        webhookTimestamp: Date.now(),
        sessionUrl: null,
        issueId: "issue-1",
        issueIdentifier: "ENG-42",
        issueTitle: `Rotate ${marker}`,
        teamKey: "ENG",
      },
      Date.now(),
    );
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
    await sleep(500);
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
    await sleep(500);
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
    await sleep(500);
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
      before: (loaded) =>
        loaded.store.insertOutboundSession(
          { sessionId: "sess-old", sessionUrl: null },
          {
            threadId: "thr_bb",
            organizationId: "org-1",
            issueId: "issue-1",
            issueIdentifier: "ENG-42",
            issueTitle: "Fix login redirect",
            teamKey: "ENG",
            projectId: "proj_1",
            environmentId: null,
            threadUrl: stored,
            cursorSeq: 3,
            createdAt: Date.now(),
          },
          Date.now(),
        ) &&
        void (
          // A question notice an earlier version owed, with the URL in its text.
          loaded.store.oweReply(
            "sess-old",
            final("ask:pint_old", {
              type: "elicitation",
              // Unnormalized, with a literal @ inside its password.
              body: `bb's thread is waiting for an answer to a question. Answer it in bb: ${stored.replace("hunter22-link", "hunter22@tail-secret")}.`,
            }),
            Date.now(),
          )
        ),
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
