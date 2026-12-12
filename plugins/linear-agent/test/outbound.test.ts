/**
 * Phase 5: `bb linear session start` (outbound.ts). A Linear session created
 * from bb on an existing issue is linked to the thread, gets its first
 * thought, link and issue move, and then mirrors only what the thread does
 * after it. Whether Linear sends a `created` webhook for an app's own session
 * is not documented, so every order is covered: the answer first, the
 * webhook first, no webhook, and a lost answer whose webhook comes later.
 */
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, test } from "vitest";
import {
  agentLinear,
  appendEvent,
  createdEvent,
  sessionServices,
  sleep,
  type Started,
  startPlugin,
  threadWorld,
  turnEvents,
  waitFor,
} from "./session-fixtures.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function start(options: Parameters<typeof startPlugin>[0] = {}): Promise<Started> {
  const started = await startPlugin(options);
  cleanups.push(started.stop);
  return started;
}

const cli = async (started: Started, args: string[], ctx: { threadId?: string } = {}) => {
  const result = await started.loaded.harness.behavior.runCli(
    ["session", "start", ...args],
    ctx as never,
  );
  return {
    ...result,
    json: (() => {
      try {
        return JSON.parse(result.stdout);
      } catch {
        return null;
      }
    })(),
  };
};

/** A thread that already ran one turn: its reply must never reach the new session. */
function worldWithHistory() {
  const world = threadWorld();
  world.events.set("thr_bb", turnEvents(1, [], "An old reply from before the session."));
  return world;
}

/** The app's own `created` webhook: no person started it. */
const ownCreated = (sessionId: string) => {
  const body = JSON.parse(createdEvent(Date.now(), { sessionId })) as Record<string, any>;
  body.agentSession.url = `https://linear.app/acme/issue/ENG-42#agent-session-${sessionId}`;
  return JSON.stringify(body);
};

/** A session a person started on ENG-42: its creator is not the app. */
const humanCreated = (sessionId: string) => {
  const body = JSON.parse(createdEvent(Date.now(), { sessionId })) as Record<string, any>;
  body.agentSession.creatorId = "user-7";
  return JSON.stringify(body);
};

/** A person's follow-up in a session, or with `stop`, their stop. */
const prompted = (sessionId: string, activityId: string, body: string, stop = false) => {
  const at = Date.now();
  return JSON.stringify({
    type: "AgentSessionEvent",
    action: "prompted",
    organizationId: "org-1",
    oauthClientId: "client-123",
    appUserId: "app-user-1",
    createdAt: new Date(at).toISOString(),
    webhookTimestamp: at,
    webhookId: `webhook-${activityId}`,
    agentSession: { id: sessionId, status: "active" },
    agentActivity: {
      id: activityId,
      agentSessionId: sessionId,
      createdAt: new Date(at).toISOString(),
      body,
      content: { type: "prompt", body },
      ...(stop ? { signal: "stop" } : {}),
      user: { id: "user-7", name: "Jane Doe" },
    },
  });
};

/** How ingest handled each logged webhook. */
const outcomes = (started: Started) =>
  (
    started.loaded.bb.storage
      .database()
      .prepare(`SELECT process_outcome AS outcome FROM webhook_events ORDER BY seq`)
      .all() as Array<{ outcome: string }>
  ).map((row) => row.outcome);

const thread = () =>
  makeThreadResponse({ id: "thr_bb", status: "active", environmentId: "env_thr_bb" });

describe("bb linear session start", () => {
  test("links the thread, posts its first thought, link and move, then mirrors only new turns", async () => {
    const world = worldWithHistory();
    const linear = agentLinear();
    const started = await start({ world, linear });
    const { loaded, deliver } = started;
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.exitCode).toBe(0);
    expect(out.json).toMatchObject({
      ok: true,
      threadId: "thr_bb",
      sessionId: "sess-bb-1",
      issue: { identifier: "ENG-42", title: "Fix login redirect" },
    });
    expect(linear.sessions).toEqual([{ id: "sess-bb-1", issueId: "issue-1" }]);
    const row = loaded.store.session("sess-bb-1")!;
    expect(row).toMatchObject({ origin: "bb", state: "running", threadId: "thr_bb", cursorSeq: 3 });
    // The ack lane's first thought, then the start lane's link and move.
    const ack = await waitFor(
      () => linear.of("sess-bb-1"),
      (a) => a.length >= 1,
    );
    expect(ack[0]?.content).toEqual({
      type: "thought",
      body: "Following a bb thread working on ENG-42: its progress, plan and replies show here.",
    });
    await waitFor(
      () => loaded.store.session("sess-bb-1")!,
      (s) => s.linksSet && s.issueChecked,
    );
    expect(linear.opsNamed("AgentSessionUpdate")[0]?.variables.input).toMatchObject({
      addedExternalUrls: [{ label: "bb thread", url: expect.stringContaining("/threads/thr_bb") }],
    });
    expect(linear.issue.stateType).toBe("started");
    const shown = JSON.parse((await loaded.harness.behavior.runCli(["status", "--json"])).stdout);
    expect(shown.sessions.list[0]).toMatchObject({
      sessionId: "sess-bb-1",
      origin: "bb",
      route: { rule: "started-from-bb" },
      threadId: "thr_bb",
      pending: [],
    });
    // A Linear webhook for the same session, after the answer, is a duplicate: no spawn.
    await deliver(ownCreated("sess-bb-1"));
    await waitFor(
      () => outcomes(started),
      (o) => o.length === 1 && o[0] !== null,
    );
    expect(outcomes(started)).toEqual(["duplicate"]);
    expect(world.spawns).toHaveLength(0);
    // The thread's next turn answers in the session; the old one never does.
    for (const event of turnEvents(4, [], "Fixed it.")) appendEvent(world, "thr_bb", { ...event });
    await loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: 7,
    } as never);
    const posted = await waitFor(
      () => linear.of("sess-bb-1"),
      (a) => a.some((activity) => activity.content.type === "response"),
    );
    const responses = posted.filter((a) => a.content.type === "response");
    expect(responses.map((a) => a.content.body)).toEqual(["Fixed it."]);
    expect(JSON.stringify(linear.activities)).not.toContain("An old reply");
  });

  test("BBP-369 #4: a thread spawned for a session bb has not linked yet cannot start another", async () => {
    const world = worldWithHistory();
    world.metadata.set("thr_bb", {
      linearAgentSessionId: "session-9",
      linearOrganizationId: "org-1",
      linearIssueId: "issue-1",
    });
    const linear = agentLinear();
    const started = await start({ world, linear });
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.exitCode).not.toBe(0);
    expect(out.stdout + out.stderr).toMatch(/still linking/);
    expect(linear.opsNamed("AgentSessionCreateOnIssue")).toHaveLength(0);
  });

  test("the webhook for the session being created waits for the answer, then is a duplicate", async () => {
    const world = worldWithHistory();
    let deliverLater: ((body: string) => Promise<Response>) | null = null;
    let duringCreate: Array<string | null> = [];
    const linear = agentLinear({
      onSessionCreate: async (session) => {
        expect((await deliverLater!(ownCreated(session.id))).status).toBe(200);
        await sleep(300);
        duringCreate = outcomes(started);
        // Held: nothing recorded, nothing posted.
        expect(started.loaded.store.session(session.id)).toBeNull();
        expect(linear.of(session.id)).toHaveLength(0);
      },
    });
    const started = await start({ world, linear });
    deliverLater = started.deliver;
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    expect(duringCreate).toEqual([null]);
    expect(started.loaded.store.session("sess-bb-1")).toMatchObject({
      origin: "bb",
      threadId: "thr_bb",
      cursorSeq: 3,
    });
    expect(started.loaded.store.claim("thr_bb")).toBeNull();
    await waitFor(
      () => outcomes(started),
      (o) => o[0] !== null,
    );
    expect(outcomes(started)).toEqual(["duplicate"]);
    expect(world.spawns).toHaveLength(0);
  });

  test("a follow-up for the session being created, sent before the answer, reaches the thread once it links", async () => {
    const world = worldWithHistory();
    let deliverLater: ((body: string) => Promise<Response>) | null = null;
    const linear = agentLinear({
      onSessionCreate: async (session) => {
        await deliverLater!(ownCreated(session.id));
        await deliverLater!(prompted(session.id, "act-early", "Also check the logout page."));
        await sleep(300);
        expect(world.sends).toHaveLength(0);
      },
    });
    const started = await start({ world, linear });
    deliverLater = started.deliver;
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    const [send] = await waitFor(
      () => world.sends,
      (s) => s.length === 1,
    );
    expect(send).toMatchObject({ threadId: "thr_bb" });
    expect(send!.text).toContain("Also check the logout page.");
  });

  test("a stop sent before the answer silences the session from the moment it links", async () => {
    const world = worldWithHistory();
    let deliverLater: ((body: string) => Promise<Response>) | null = null;
    const linear = agentLinear({
      onSessionCreate: async (session) => {
        await deliverLater!(ownCreated(session.id));
        await deliverLater!(prompted(session.id, "act-stop", "Stop", true));
        await sleep(300);
      },
    });
    const started = await start({ world, linear });
    deliverLater = started.deliver;
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    expect(started.loaded.store.session("sess-bb-1")!.stopAt).not.toBeNull();
    await waitFor(
      () => world.stops,
      (stops) => stops.includes("thr_bb"),
    );
    // The thread answers after the stop: nothing of it reaches Linear.
    for (const event of turnEvents(4, [], "Still working on it.")) {
      appendEvent(world, "thr_bb", { ...event });
    }
    await started.loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: 7,
    } as never);
    await sleep(500);
    expect(JSON.stringify(linear.of("sess-bb-1"))).not.toContain("Still working on it.");
  });

  test("a scheduler restarted mid-create keeps the claim, so the create still links its session", async () => {
    const world = worldWithHistory();
    let restart: (() => Promise<void>) | null = null;
    let deliverLater: ((body: string) => Promise<Response>) | null = null;
    const linear = agentLinear({
      onSessionCreate: async (session) => {
        await deliverLater!(ownCreated(session.id));
        await restart!();
        await sleep(300);
        expect(started.loaded.store.claim("thr_bb")).not.toBeNull();
      },
    });
    const started = await start({ world, linear, services: false });
    const { harness } = started.loaded;
    const others = sessionServices(harness).filter((name) => name !== "session-scheduler");
    started.run(others);
    let scheduler = harness.behavior.runService("session-scheduler");
    cleanups.push(async () => {
      scheduler.controller.abort();
      await Promise.allSettled([scheduler.done]);
    });
    restart = async () => {
      scheduler.controller.abort();
      await Promise.allSettled([scheduler.done]);
      scheduler = harness.behavior.runService("session-scheduler");
    };
    deliverLater = started.deliver;
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    await waitFor(
      () => outcomes(started),
      (o) => o[0] !== null,
    );
    expect(outcomes(started)).toEqual(["duplicate"]);
    expect(world.spawns).toHaveLength(0);
  });

  test("a person's session on the issue is acknowledged at once, while a create waits", async () => {
    const world = worldWithHistory();
    let deliverLater: ((body: string) => Promise<Response>) | null = null;
    let duringCreate: number | null = null;
    const linear = agentLinear({
      onSessionCreate: async (session) => {
        await deliverLater!(ownCreated(session.id));
        await deliverLater!(humanCreated("sess-human"));
        const acked = await waitFor(
          () => linear.of("sess-human"),
          (a) => a.length >= 1,
        );
        duringCreate = acked.length;
        // The app's own webhook still waits for the answer.
        expect(started.loaded.store.session(session.id)).toBeNull();
      },
    });
    const started = await start({ world, linear });
    deliverLater = started.deliver;
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    expect(duringCreate).toBeGreaterThanOrEqual(1);
    expect(started.loaded.store.session("sess-human")).toMatchObject({ origin: "linear" });
    expect(started.loaded.store.session("sess-bb-1")).toMatchObject({ threadId: "thr_bb" });
    await waitFor(
      () => outcomes(started),
      (o) => o.every((outcome) => outcome !== null),
    );
    expect(outcomes(started)).toEqual(["duplicate", "recorded"]);
  });

  test("an automation's session announced before B's answer gets its own thread; B links only its own", async () => {
    const world = worldWithHistory();
    let deliverLater: ((body: string) => Promise<Response>) | null = null;
    const linear = agentLinear({
      onSessionCreate: async () => {
        // No creatorId, on the same issue: it looks like bb's own until the answer says otherwise.
        await deliverLater!(ownCreated("sess-automation"));
        await sleep(300);
        expect(started.loaded.store.session("sess-automation")).toBeNull();
        expect(linear.of("sess-automation")).toHaveLength(0);
      },
    });
    const started = await start({ world, linear });
    deliverLater = started.deliver;
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    expect(started.loaded.store.sessionByThread("thr_bb")?.sessionId).toBe("sess-bb-1");
    // Released unchanged: the usual path records it and starts a thread of its own.
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    expect(started.loaded.store.session("sess-automation")).toMatchObject({ origin: "linear" });
    expect(started.loaded.store.session("sess-automation")?.threadId).not.toBe("thr_bb");
    expect(outcomes(started)).toEqual(["recorded"]);
  });

  test("A's late webhook while B's create is pending is a duplicate and leaves B's claim alone", async () => {
    const world = worldWithHistory();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let creates = 0;
    const linear = agentLinear({
      onSessionCreate: async () => {
        creates += 1;
        if (creates === 2) await held;
      },
    });
    const started = await start({ world, linear });
    const a = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(a.json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    const b = cli(started, ["ENG-42", "--thread", "thr_two", "--json"]);
    await waitFor(
      () => creates,
      (n) => n === 2,
    );
    await started.deliver(ownCreated("sess-bb-1"));
    await waitFor(
      () => outcomes(started),
      (o) => o[0] !== null,
    );
    expect(outcomes(started)).toEqual(["duplicate"]);
    expect(started.loaded.store.claim("thr_two")).not.toBeNull();
    release();
    expect((await b).json).toMatchObject({ ok: true, sessionId: "sess-bb-2" });
    expect(started.loaded.store.session("sess-bb-2")?.threadId).toBe("thr_two");
    await started.deliver(ownCreated("sess-bb-2"));
    await waitFor(
      () => outcomes(started),
      (o) => o.length === 2 && o[1] !== null,
    );
    expect(outcomes(started)).toEqual(["duplicate", "duplicate"]);
    expect(world.spawns).toHaveLength(0);
  });

  test("a lost answer releases what was held, and its session is handled like any other", async () => {
    const world = worldWithHistory();
    let deliverLater: ((body: string) => Promise<Response>) | null = null;
    const linear = agentLinear({
      fail: { AgentSessionCreateOnIssue: ["lost"] },
      onSessionCreate: async () => {
        await deliverLater!(ownCreated("sess-automation"));
        await sleep(200);
      },
    });
    const started = await start({ world, linear });
    deliverLater = started.deliver;
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.exitCode).not.toBe(0);
    expect(out.stdout + out.stderr).toMatch(/a session may exist on ENG-42/);
    expect(started.loaded.store.claim("thr_bb")).toBeNull();
    expect(started.loaded.store.sessionByThread("thr_bb")).toBeNull();
    // What was held goes the usual way, and so does the lost session when Linear announces it.
    await started.deliver(ownCreated("sess-bb-1"));
    await waitFor(
      () => world.spawns.length,
      (n) => n === 2,
    );
    expect(outcomes(started)).toEqual(["recorded", "recorded"]);
    expect(started.loaded.store.session("sess-bb-1")).toMatchObject({ origin: "linear" });
    expect(started.loaded.store.sessionByThread("thr_bb")).toBeNull();
    // The thread can start again at once.
    const again = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(again.json).toMatchObject({ ok: true, sessionId: "sess-bb-2" });
  });

  test("a refusal creates nothing and leaves no claim", async () => {
    const linear = agentLinear({ granted: ["OPS"] });
    const started = await start({ world: worldWithHistory(), linear });
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb"]);
    expect(out.exitCode).not.toBe(0);
    expect(out.stdout + out.stderr).toMatch(/Team ENG is not among the teams/);
    expect(linear.sessions).toHaveLength(0);
    expect(started.loaded.store.claim("thr_bb")).toBeNull();

    const refused = agentLinear({ fail: { AgentSessionCreateOnIssue: [{ status: 400 }] } });
    const other = await start({ world: worldWithHistory(), linear: refused });
    const result = await cli(other, ["ENG-42", "--thread", "thr_bb"]);
    expect(result.stdout + result.stderr).toMatch(/Linear refused the request/);
    expect(other.loaded.store.claim("thr_bb")).toBeNull();
  });

  test("defaults to the calling thread, and refuses a second session or no thread", async () => {
    const started = await start({ world: worldWithHistory() });
    const none = await cli(started, ["ENG-42"]);
    expect(none.stdout + none.stderr).toMatch(/No thread to link/);
    const ok = await cli(started, ["ENG-42", "--json"], { threadId: "thr_bb" });
    expect(ok.json).toMatchObject({ ok: true, threadId: "thr_bb" });
    const second = await cli(started, ["ENG-42"], { threadId: "thr_bb" });
    expect(second.stdout + second.stderr).toMatch(/already linked to the Linear session on ENG-42/);
    const bad = await cli(started, ["not an issue"], { threadId: "thr_other" });
    expect(bad.stdout + bad.stderr).toMatch(/is not a Linear issue identifier/);
  });

  test("two starts on one issue at once: the second fails, and only the first creates", async () => {
    const world = worldWithHistory();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const creating: string[] = [];
    const linear = agentLinear({
      onSessionCreate: async (session) => {
        creating.push(session.id);
        await held;
      },
    });
    const started = await start({ world, linear });
    const first = cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    await waitFor(
      () => creating.length,
      (n) => n === 1,
    );
    const second = await cli(started, ["ENG-42", "--thread", "thr_two", "--json"]);
    expect(second.stdout + second.stderr).toMatch(
      /Another bb thread is starting a Linear session on ENG-42/,
    );
    release();
    expect((await first).json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    expect(started.loaded.store.sessionByThread("thr_two")).toBeNull();
    expect(started.loaded.store.claim("thr_two")).toBeNull();
    expect(creating).toHaveLength(1);
  });

  test("two starts on one thread at once: the second fails and nothing more is created", async () => {
    const world = worldWithHistory();
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const creating: string[] = [];
    const linear = agentLinear({
      onSessionCreate: async (session) => {
        creating.push(session.id);
        await held;
      },
    });
    const started = await start({ world, linear });
    const first = cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    await waitFor(
      () => creating.length,
      (n) => n === 1,
    );
    const second = await cli(started, ["OPS-7", "--thread", "thr_bb", "--json"]);
    expect(second.stdout + second.stderr).toMatch(/start for this thread is already running/);
    release();
    expect((await first).json).toMatchObject({ ok: true });
    const third = await cli(started, ["ENG-42", "--thread", "thr_bb"]);
    expect(third.stdout + third.stderr).toMatch(/already linked/);
    expect(creating).toHaveLength(1);
  });

  test("a title carrying a credential is redacted before it is stored", async () => {
    const marker = `ghp_${"Y".repeat(36)}`;
    const linear = agentLinear({ issue: { title: `Rotate ${marker}` } });
    const started = await start({ world: worldWithHistory(), linear });
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.stdout).not.toContain(marker);
    const stored = started.loaded.bb.storage
      .database()
      .prepare(`SELECT issue_title AS title FROM agent_sessions WHERE thread_id = 'thr_bb'`)
      .get() as { title: string };
    expect(stored.title).toBe("Rotate [redacted]");
  });

  test("an archived thread is refused", async () => {
    const world = worldWithHistory();
    world.archived.add("thr_bb");
    const linear = agentLinear();
    const started = await start({ world, linear });
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb"]);
    expect(out.stdout + out.stderr).toMatch(/thr_bb is archived/);
    expect(linear.sessions).toHaveLength(0);
  });
});

describe("BBP-369 #2: the opening acknowledgement never lands after the session's answer", () => {
  /** The activities posted to `sessionId`, as `type: body` for thoughts and responses. */
  const timeline = (linear: ReturnType<typeof agentLinear>, sessionId: string) =>
    linear.of(sessionId).map((a) => a.content.type);

  /** Completes the thread's next turn, as bb reports it. */
  const finishTurn = async (started: Started) => {
    for (const event of turnEvents(4, [], "Fixed it.")) appendEvent(started.world, "thr_bb", event);
    await started.loaded.harness.behavior.emitThreadEvent("experimental_thread.events", {
      thread: thread(),
      sequence: 7,
    } as never);
  };

  test("acknowledged first, then the turn completes: thought, then response", async () => {
    const linear = agentLinear();
    const started = await start({ world: worldWithHistory(), linear });
    expect((await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"])).json).toMatchObject({
      ok: true,
    });
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!.ackAt,
      (at) => at !== null,
    );
    await finishTurn(started);
    await waitFor(
      () => timeline(linear, "sess-bb-1"),
      (types) => types.includes("response"),
    );
    await sleep(300);
    expect(timeline(linear, "sess-bb-1")).toEqual(["thought", "response"]);
  });

  test("the turn completes while the acknowledgement is in flight: the response waits for it", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const linear = agentLinear({ failSession: { "sess-bb-1": [{ hold: held }] } });
    const started = await start({ world: worldWithHistory(), linear });
    expect((await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"])).json).toMatchObject({
      ok: true,
    });
    // The acknowledgement is on the wire, held.
    await waitFor(
      () => linear.opsNamed("AgentActivityCreate").length,
      (n) => n === 1,
    );
    await finishTurn(started);
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!.finalKey,
      (key) => key !== null,
    );
    await sleep(300);
    expect(linear.opsNamed("AgentActivityCreate")).toHaveLength(1);
    release();
    await waitFor(
      () => timeline(linear, "sess-bb-1"),
      (types) => types.includes("response"),
    );
    await sleep(300);
    expect(timeline(linear, "sess-bb-1")).toEqual(["thought", "response"]);
    expect(linear.of("sess-bb-1")[0]?.content.body).toMatch(/^Following a bb thread/);
  });

  test("a turn that completes while Linear keeps refusing the acknowledgement posts its response, and no thought follows", async () => {
    const linear = agentLinear({
      failSession: { "sess-bb-1": [{ status: 400 }, { status: 400 }, { status: 400 }] },
    });
    const started = await start({ world: worldWithHistory(), linear });
    expect((await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"])).json).toMatchObject({
      ok: true,
    });
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!.ackAttempts,
      (n) => n >= 1,
    );
    await finishTurn(started);
    await waitFor(
      () => timeline(linear, "sess-bb-1"),
      (types) => types.includes("response"),
      15_000,
    );
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!,
      (row) => row.ackDueAt === null && row.linksSet && row.issueChecked,
    );
    await sleep(300);
    const types = timeline(linear, "sess-bb-1");
    expect(types.slice(types.indexOf("response") + 1)).toEqual([]);
  }, 20_000);

  test("a follow-up's thought after the response does not make the opening thought owed again", async () => {
    const agent = agentLinear();
    // Linear refuses the opening thought for now; everything else goes.
    let refuseAck = true;
    const fetch: typeof agent.fetch = async (input, init) =>
      refuseAck && typeof init?.body === "string" && init.body.includes("Following a bb thread")
        ? new Response(JSON.stringify({ errors: [{ message: "refused" }] }), { status: 400 })
        : agent.fetch(input, init);
    const linear = { ...agent, fetch };
    const started = await start({ world: worldWithHistory(), linear });
    expect((await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"])).json).toMatchObject({
      ok: true,
    });
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!.ackAttempts,
      (n) => n >= 1,
    );
    await finishTurn(started);
    await waitFor(
      () => timeline(linear, "sess-bb-1"),
      (types) => types.includes("response"),
    );
    // Someone answers in Linear: its acknowledging thought is the latest activity.
    await started.deliver(prompted("sess-bb-1", "act-after", "Thanks, also check logout."));
    await waitFor(
      () => linear.of("sess-bb-1").map((a) => a.content.body),
      (bodies) => bodies.includes("Passing your message to the bb thread."),
    );
    refuseAck = false;
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!,
      (row) => row.ackDueAt === null && row.linksSet && row.issueChecked,
      15_000,
    );
    await sleep(300);
    const bodies = linear.of("sess-bb-1").map((a) => String(a.content.body ?? ""));
    expect(bodies.filter((body) => body.startsWith("Following a bb thread"))).toEqual([]);
  }, 25_000);

  test("review 3: an opening thought whose answer timed out holds the response until it is settled", async () => {
    const agent = agentLinear();
    let late!: () => void;
    const landsLate = new Promise<void>((resolve) => (late = resolve));
    let timedOut = false;
    // The first opening thought: the client times out, Linear finishes it later.
    const fetch: typeof agent.fetch = async (input, init) => {
      if (
        !timedOut &&
        typeof init?.body === "string" &&
        init.body.includes("Following a bb thread")
      ) {
        timedOut = true;
        void landsLate.then(() => agent.fetch(input, init));
        throw new DOMException("The operation timed out.", "TimeoutError");
      }
      return agent.fetch(input, init);
    };
    const linear = { ...agent, fetch };
    const started = await start({ world: worldWithHistory(), linear });
    expect((await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"])).json).toMatchObject({
      ok: true,
    });
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!.ackAttempts,
      (n) => n >= 1,
    );
    await finishTurn(started);
    await waitFor(
      () => timeline(linear, "sess-bb-1"),
      (types) => types.includes("response"),
      10_000,
    );
    late();
    await sleep(500);
    expect(timeline(linear, "sess-bb-1")).toEqual(["thought", "response"]);
  }, 15_000);

  test("review 4: a failure recording the response never lets the opening thought follow it", async () => {
    const agent = agentLinear();
    let refuseAck = true;
    const fetch: typeof agent.fetch = async (input, init) =>
      refuseAck && typeof init?.body === "string" && init.body.includes("Following a bb thread")
        ? new Response(JSON.stringify({ errors: [{ message: "refused" }] }), { status: 400 })
        : agent.fetch(input, init);
    const linear = { ...agent, fetch };
    const started = await start({ world: worldWithHistory(), linear });
    // SQLite fails the first write that records an activity after a final's slot is freed.
    const db = started.loaded.bb.storage.database();
    expect(started.loaded.bb.storage.database()).toBe(db);
    const prepare = db.prepare.bind(db);
    let slotFreed = false;
    let injected = false;
    db.prepare = ((sql: string) => {
      if (sql.includes("SET final_key = NULL, final_body = NULL")) slotFreed = true;
      if (slotFreed && !injected && sql.includes("last_activity_at = ?")) {
        injected = true;
        throw new Error("SQLITE_IOERR: disk I/O error (injected)");
      }
      return prepare(sql);
    }) as typeof db.prepare;
    expect((await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"])).json).toMatchObject({
      ok: true,
    });
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!.ackAttempts,
      (n) => n >= 1,
    );
    await finishTurn(started);
    await waitFor(
      () => injected,
      (done) => done,
    );
    refuseAck = false;
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!,
      (row) => row.finalKey === null && row.ackDueAt === null && row.linksSet,
      15_000,
    );
    await sleep(1_500);
    expect(timeline(linear, "sess-bb-1")).toEqual(["response"]);
  }, 25_000);

  test("review r2 5: archived while an acknowledgement of unknown outcome waits: setup is still made", async () => {
    const linear = agentLinear({ failSession: { "sess-bb-1": [{ status: 503 }] } });
    const started = await start({ world: worldWithHistory(), linear });
    expect((await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"])).json).toMatchObject({
      ok: true,
    });
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!.ackAttempts,
      (n) => n >= 1,
    );
    started.world.archived.add("thr_bb");
    await started.loaded.harness.behavior.emitThreadEvent("thread.archived", {
      thread: thread(),
    } as never);
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!,
      (row) => row.state === "ended",
    );
    const row = await waitFor(
      () => started.loaded.store.session("sess-bb-1")!,
      (s) => s.ackDueAt === null && s.linksSet && s.issueChecked,
      3_000,
    );
    expect(row.startDueAt).toBeNull();
    expect(linear.opsNamed("AgentSessionUpdate")).toHaveLength(1);
    expect(linear.issue.stateType).toBe("started");
    const shown = JSON.parse(
      (await started.loaded.harness.behavior.runCli(["status", "--json"])).stdout,
    );
    expect(shown.sessions.list[0]).toMatchObject({ sessionId: "sess-bb-1", pending: [] });
  }, 15_000);

  test("archived before the acknowledgement goes: the link and the issue move are still made", async () => {
    // Refused for now: Linear answered, so nothing of it can land later.
    const linear = agentLinear({ failSession: { "sess-bb-1": [{ status: 400 }] } });
    const started = await start({ world: worldWithHistory(), linear });
    expect((await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"])).json).toMatchObject({
      ok: true,
    });
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!.ackAttempts,
      (n) => n >= 1,
    );
    started.world.archived.add("thr_bb");
    await started.loaded.harness.behavior.emitThreadEvent("thread.archived", {
      thread: thread(),
    } as never);
    await waitFor(
      () => started.loaded.store.session("sess-bb-1")!,
      (row) => row.state === "ended",
    );
    const row = await waitFor(
      () => started.loaded.store.session("sess-bb-1")!,
      (s) => s.ackDueAt === null && s.linksSet && s.issueChecked,
      10_000,
    );
    expect(row.startDueAt).toBeNull();
    expect(linear.opsNamed("AgentSessionUpdate")).toHaveLength(1);
    expect(linear.issue.stateType).toBe("started");
    const shown = JSON.parse(
      (await started.loaded.harness.behavior.runCli(["status", "--json"])).stdout,
    );
    expect(shown.sessions.list[0]).toMatchObject({ sessionId: "sess-bb-1", pending: [] });
  }, 15_000);
});
