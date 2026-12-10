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

  test("a created webhook that arrives before Linear's answer is adopted, never spawned", async () => {
    const world = worldWithHistory();
    let deliverLater: ((body: string) => Promise<Response>) | null = null;
    const linear = agentLinear({
      onSessionCreate: async (session) => {
        const response = await deliverLater!(ownCreated(session.id));
        expect(response.status).toBe(200);
        await sleep(300);
      },
    });
    const started = await start({ world, linear });
    deliverLater = started.deliver;
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    const row = started.loaded.store.session("sess-bb-1")!;
    expect(row).toMatchObject({ origin: "bb", threadId: "thr_bb", cursorSeq: 3 });
    expect(started.loaded.store.claim("thr_bb")).toBeNull();
    // Ingest recorded it from the webhook; the answer then found it there.
    expect(outcomes(started)).toEqual(["adopted"]);
    await waitFor(
      () => started.linear.of("sess-bb-1"),
      (a) => a.length >= 1,
    );
    expect(world.spawns).toHaveLength(0);
  });

  test("a person mentioning bb on the issue meanwhile still gets a thread of their own", async () => {
    const world = worldWithHistory();
    let deliverLater: ((body: string) => Promise<Response>) | null = null;
    const linear = agentLinear({
      onSessionCreate: async () => {
        const human = JSON.parse(createdEvent(Date.now(), { sessionId: "session-human" }));
        human.agentSession.creatorId = "user-ada";
        await deliverLater!(JSON.stringify(human));
        await sleep(300);
      },
    });
    const started = await start({ world, linear });
    deliverLater = started.deliver;
    await cli(started, ["ENG-42", "--thread", "thr_bb"]);
    await waitFor(
      () => world.spawns.length,
      (n) => n === 1,
    );
    expect(started.loaded.store.session("session-human")?.origin).toBe("linear");
    expect(started.loaded.store.session("sess-bb-1")?.threadId).toBe("thr_bb");
  });

  test("a lost answer may have created the session: the caller is told, and its webhook is adopted later", async () => {
    const world = worldWithHistory();
    const linear = agentLinear({ fail: { AgentSessionCreateOnIssue: ["lost"] } });
    const started = await start({ world, linear });
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.exitCode).not.toBe(0);
    expect(out.stdout + out.stderr).toMatch(/session may exist on ENG-42/);
    expect(started.loaded.store.claim("thr_bb")).not.toBeNull();
    // A second start right away refuses: the first may still land.
    const again = await cli(started, ["ENG-42", "--thread", "thr_bb"]);
    expect(again.stdout + again.stderr).toMatch(/is being created on ENG-42/);
    // Linear announces the session it made; bb links it to the thread.
    await started.deliver(ownCreated("sess-bb-1"));
    await waitFor(
      () => started.loaded.store.session("sess-bb-1"),
      (s) => s?.threadId === "thr_bb",
    );
    expect(outcomes(started)).toEqual(["adopted"]);
    await waitFor(
      () => started.linear.of("sess-bb-1"),
      (a) => a.length >= 1,
    );
    expect(world.spawns).toHaveLength(0);
    expect(linear.sessions).toHaveLength(1);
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

  test("two starts on one issue at once: the second fails, and the webhook goes to the first", async () => {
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
    // The webhook comes while the first create waits: it can only be the first start's.
    await started.deliver(ownCreated("sess-bb-1"));
    await waitFor(
      () => started.loaded.store.session("sess-bb-1"),
      (s) => s !== null,
    );
    release();
    expect((await first).json).toMatchObject({ ok: true, sessionId: "sess-bb-1" });
    expect(started.loaded.store.session("sess-bb-1")?.threadId).toBe("thr_bb");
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

  test("an unconfirmed start holds the issue, so its late webhook cannot reach another thread", async () => {
    const world = worldWithHistory();
    const linear = agentLinear({ fail: { AgentSessionCreateOnIssue: ["lost"] } });
    const started = await start({ world, linear });
    const lost = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(lost.stdout + lost.stderr).toMatch(/session may exist on ENG-42/);
    const other = await cli(started, ["ENG-42", "--thread", "thr_two", "--json"]);
    expect(other.stdout + other.stderr).toMatch(
      /bb thread thr_bb started a Linear session on ENG-42 that Linear has not confirmed yet/,
    );
    expect(started.loaded.store.claim("thr_two")).toBeNull();
    await started.deliver(ownCreated("sess-bb-1"));
    await waitFor(
      () => started.loaded.store.session("sess-bb-1"),
      (s) => s?.threadId === "thr_bb",
    );
    expect(linear.sessions).toHaveLength(1);
  });

  test("a create whose session bb holds for another thread reports failure, not success", async () => {
    const world = worldWithHistory();
    let deliverLater: ((body: string) => Promise<Response>) | null = null;
    const linear = agentLinear({
      // An automation's session on the same issue is announced first and adopted.
      onSessionCreate: async () => {
        await deliverLater!(ownCreated("sess-automation"));
        await sleep(300);
      },
    });
    const started = await start({ world, linear });
    deliverLater = started.deliver;
    const out = await cli(started, ["ENG-42", "--thread", "thr_bb", "--json"]);
    expect(out.exitCode).not.toBe(0);
    expect(out.stdout + out.stderr).toMatch(
      /Linear created the session sess-bb-1 on ENG-42, but bb has this thread linked to another session/,
    );
    expect(started.loaded.store.session("sess-bb-1")).toBeNull();
    expect(started.loaded.store.claim("thr_bb")).toBeNull();
  });

  test("a refused replacement keeps the thread's lost claim for its late webhook", async () => {
    const started = await start({ world: worldWithHistory() });
    const { store } = started.loaded;
    const claim = (threadId: string, issueId: string, createdAt: number) => ({
      threadId,
      organizationId: "org-1",
      issueId,
      issueIdentifier: issueId === "issue-1" ? "ENG-42" : "ENG-7",
      issueTitle: null,
      teamKey: "ENG",
      projectId: "proj_1",
      environmentId: null,
      threadUrl: null,
      cursorSeq: 0,
      createdAt,
    });
    expect(store.putClaim(claim("thr_a", "issue-1", 1), 0)).toEqual({ ok: true });
    expect(store.putClaim(claim("thr_b", "issue-7", 2), 0)).toEqual({ ok: true });
    // thr_a tries issue-7, which thr_b holds: refused, and its own claim stays.
    expect(store.putClaim(claim("thr_a", "issue-7", 3), 0, true)).toMatchObject({
      ok: false,
      reason: "issue-claimed",
    });
    expect(store.claim("thr_a")).toMatchObject({ issueId: "issue-1", createdAt: 1 });
    // Without replaceOwn the thread's claim is never overwritten.
    expect(store.putClaim(claim("thr_a", "issue-1", 4), 0)).toEqual({
      ok: false,
      reason: "thread-claimed",
    });
    // Its own issue again: replaced in one step.
    expect(store.putClaim(claim("thr_a", "issue-1", 5), 0, true)).toEqual({ ok: true });
    expect(store.claim("thr_a")).toMatchObject({ issueId: "issue-1", createdAt: 5 });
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
