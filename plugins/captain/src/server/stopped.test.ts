import { run } from "../../test/run.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { describe, expect, test, vi } from "vite-plus/test";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { CrewRoster } from "../contract/rpc.ts";
import { STALL_WAKE_AFTER_MS } from "./check.ts";
import { withStopped } from "./stopped.ts";
import {
  captainSession,
  deferred,
  expectCliOk,
  fireRoutine,
  PLUGIN_CALLER,
  sentTexts,
  sentTo,
  wireRoutineRun,
  runPass,
} from "../../test/test-host.ts";

const TASK = "BBP-1";
const OTHER = "BBP-2";
const CONTINUE = "Continue where you stopped.";
const THEIRS = "the user stopped it, and only they can continue it";
type Status = { rows: { thread: string | null; state: string }[]; counts: Record<string, number> };

/** A Captain with one Implement thread on `TASK`, working. */
async function setup() {
  const s = await captainSession({ tasks: [TASK, OTHER] });
  const { host, captainId, rpc, asJson } = s;
  const crewId = await s.dispatch(TASK);
  const pass = async (after = 0) => {
    host.setNow(host.now() + after);
    await runPass(host);
  };
  return {
    ...s,
    crewId,
    pass,
    /** The user presses Stop; time has moved, as it has whenever a turn ran. */
    stop: (reason?: string) => (host.setNow(host.now() + 1_000), host.stopThread(crewId, reason)),
    state: async () => {
      const { json } = await asJson<Status>(["status", "--all"]);
      const roster = await rpc<CrewRoster>("crewRoster", { captainId });
      return [
        json.rows.find((row) => row.thread === crewId)?.state,
        roster.members.find((member) => member.threadId === crewId)?.state,
      ];
    },
    told: () => sentTexts(host, crewId),
    proceed: () => rpc<{ state: string }>("continueCrew", { threadId: crewId }),
    /** What `message.dispatch` answers for a message to the crew thread. */
    hook: (over: Parameters<typeof makeMessageDispatchHookContext>[0] = {}) =>
      host.currentHarness().inspection.registrations.hooks["message.dispatch"]!(
        makeMessageDispatchHookContext({
          thread: makeThreadResponse(host.threads.get(crewId) as never),
          attempt: "start-turn",
          initiator: "agent",
          senderThreadId: "thr_someone",
          ...over,
        }),
      ),
  };
}

describe("reading a whole crew", () => {
  /** Threads whose reads never answer until released, then one that answers at once. */
  const crewOf = (slow: number) => {
    const gate = deferred();
    const list = vi.fn(async ({ threadId }: { threadId: string }) => {
      if (threadId !== "thr_quick") await gate.promise;
      return [{ type: "system/thread/interrupted", data: { reason: "manual-stop" } }];
    });
    const bb = { sdk: { threads: { events: { list } } } } as unknown as Pick<BbPluginApi, "sdk">;
    const ids = [...Array.from({ length: slow }, (_, n) => `thr_slow${n}`), "thr_quick"];
    const rows = ids.map((id) => makeThreadResponse({ id, status: "idle", updatedAt: 1 }));
    const read = async () =>
      (await run(withStopped(bb, "thr_captain", rows as never))).map((thread) => thread.stopped);
    return { gate, list, read };
  };

  test.each([9, 16])(
    "%i slow reads hide no other thread, hold the list no longer than its wait, and are made once",
    async (slow) => {
      vi.useFakeTimers();
      try {
        const { gate, list, read } = crewOf(slow);
        const unread = Array.from({ length: slow }, () => undefined);
        for (let pass = 0; pass < 2; pass += 1) {
          const answer = read();
          await vi.advanceTimersByTimeAsync(500);
          expect(await answer).toEqual([...unread, true]);
          expect(list).toHaveBeenCalledTimes(slow + 1);
        }
        gate.resolve();
        await vi.advanceTimersByTimeAsync(0);
        // Everything is known now, so the list neither reads nor waits.
        expect(await read()).toEqual([...unread.map(() => true), true]);
        expect([list.mock.calls.length, vi.getTimerCount()]).toEqual([slow + 1, 0]);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("what reads as stopped", () => {
  test("crew the user stopped reads Stopped, through a reload, and never as stalled", async () => {
    const { host, captainId, stop, state, pass, told, asJson } = await setup();
    expect(await state()).toEqual(["working", "working"]);
    stop();
    expect(await state()).toEqual(["stopped", "stopped"]);
    expect((await asJson<Status>(["status"])).json.counts).toMatchObject({
      stopped: 1,
      working: 0,
      stalled: 0,
    });
    const wakes = sentTo(host, captainId).length;
    await pass();
    await pass(STALL_WAKE_AFTER_MS + 5 * 60_000);
    await host.reload();
    await pass(STALL_WAKE_AFTER_MS);
    expect(await state()).toEqual(["stopped", "stopped"]);
    expect([sentTo(host, captainId).length - wakes, told().length]).toEqual([0, 0]);
  });

  test("a thread still stopping already reads Stopped", async () => {
    const { host, crewId, stop, state } = await setup();
    stop();
    host.updateThread(crewId, { status: "stopping" });
    expect(await state()).toEqual(["stopped", "stopped"]);
  });

  test.each(["host-daemon-restarted", "provider-disconnected"])(
    "a turn cut off by %s reads as before, and stalls",
    async (reason) => {
      const { host, captainId, crewId, stop, state, pass } = await setup();
      stop(reason);
      expect(await state()).toEqual(["stalled", "idle"]);
      await pass();
      await pass(STALL_WAKE_AFTER_MS);
      expect(sentTexts(host, captainId).at(-1)).toContain(`stalled`);
      expect(sentTexts(host, captainId).at(-1)).toContain(crewId);
    },
  );

  test("control: idle crew that owes a report stalls after 15 minutes", async () => {
    const { host, captainId, crewId, state, pass } = await setup();
    host.updateThread(crewId, { status: "idle" });
    expect(await state()).toEqual(["stalled", "idle"]);
    await pass();
    await pass(STALL_WAKE_AFTER_MS);
    expect(sentTexts(host, captainId).at(-1)).toContain(crewId);
  });

  test("a thread whose events cannot be read is not woken as stalled, and keeps its clock", async () => {
    const { host, captainId, crewId, pass } = await setup();
    host.updateThread(crewId, { status: "idle", updatedAt: host.now() + 1 });
    await pass();
    // Only a moved thread is read again.
    host.updateThread(crewId, { updatedAt: host.now() + 2 });
    host.eventsFail.add(crewId);
    const wakes = sentTo(host, captainId).length;
    await pass(STALL_WAKE_AFTER_MS);
    expect(sentTo(host, captainId)).toHaveLength(wakes);
    host.eventsFail.clear();
    await pass();
    expect(sentTexts(host, captainId).at(-1)).toContain(crewId);
  });

  test("an unmoved thread's events are read once however often the crew is listed", async () => {
    const { host, crewId, stop, state } = await setup();
    stop();
    await state();
    const reads = () =>
      host.harness.inspection.sdk
        .callsTo("threads.events.list")
        .filter(([args]) => (args as { threadId: string }).threadId === crewId).length;
    const before = reads();
    await state();
    await state();
    expect(reads()).toBe(before);
  });
});

describe("nothing but the user wakes stopped crew", () => {
  test("tell by task and by thread is refused with the reason", async () => {
    const { as, crewId, stop, told } = await setup();
    stop();
    for (const target of [TASK, crewId]) {
      const refused = await as(["tell", target, "--message", "Fix the review findings"]);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr).toContain(THEIRS);
      expect(refused.stderr).toContain("--continue");
    }
    expect(told()).toEqual([]);
  });

  test("tell --all lists what it skipped, --stalled and --if-stalled leave it, and a rule waits", async () => {
    const { host, as, asJson, dispatch, crewId, stop, told, proceed } = await setup();
    const working = await dispatch(OTHER);
    host.updateThread(working, { status: "active" });
    stop();
    const all = await asJson(["tell", "--all", "--message", "Rebase"]);
    expect(all.json.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: crewId, state: "skipped" }),
        expect.objectContaining({ id: working, state: "told" }),
      ]),
    );
    expect(JSON.stringify(all.json.results)).toContain(THEIRS);
    expectCliOk(await as(["tell", "--stalled", "--message", "Report"]));
    expectCliOk(await as(["tell", crewId, "--if-stalled", "--message", "Report"]));
    const rule = await asJson(["tell", "--all", "--rule", "--message", "Use bun"]);
    expect(rule.json.results).toContainEqual(
      expect.objectContaining({ id: crewId, state: "queued" }),
    );
    expect(told()).toEqual([]);
    await proceed();
    expect(told()).toHaveLength(1);
    // The Continue's marker opens the message, so the rule comes below.
    expect(told()[0]).toMatch(/^\[captain\] continue · [\s\S]*stopped\.[\s\S]*Use bun/u);
  });

  test("changed instructions wait for it, and a repeat dispatch is refused", async () => {
    const { host, captainId, as, crewId, stop, told, pass, proceed } = await setup();
    await host.resolveConfig({
      thread: { id: crewId, parentThreadId: captainId },
      project: { id: "proj_plugins" },
    });
    stop();
    const { store } = host.server;
    const [served] = store.servedOf([crewId]);
    const older = { text: `${served!.text}\n(older)`, fingerprint: "older", servedAt: 0 };
    expect(store.swapServed(crewId, served!.fingerprint, { ...served!, ...older })).toBe(true);
    const wakes = sentTo(host, captainId).length;
    for (let n = 0; n < 3; n += 1) await pass(60_000);
    expect([told().length, sentTo(host, captainId).length - wakes]).toEqual([0, 0]);
    for (const extra of [[], ["--again"]]) {
      const refused = await as(["dispatch", TASK, "--role", "Implement", ...extra]);
      expect(refused.stderr + refused.stdout).toContain(THEIRS);
      expect(refused.exitCode).not.toBe(0);
    }
    expect(told()).toEqual([]);
    await proceed();
    host.updateThread(crewId, { status: "active", updatedAt: host.now() + 1 });
    await pass(60_000);
    expect(told().at(-1)).toContain("(older)");
  });

  test("the stuck crew routine has nothing to do for it", async () => {
    const { host, captainId, stop } = await setup();
    wireRoutineRun(host);
    stop();
    const stuck = host.server.store
      .routinesOf(captainId)
      .find((routine) => routine.name === "Stuck crew cleanup")!;
    expect(await fireRoutine(host, stuck.id, stuck.automationId!)).toMatchObject({
      state: "skipped",
    });
  });

  test("bb's dispatch checkpoint holds everyone but the user", async () => {
    const { host, crewId, hook, stop } = await setup();
    expect(await hook({ attempt: "join-turn" })).toEqual({ action: "proceed" });
    stop();
    // `bb thread tell` from any agent is refused, so the agent learns why.
    expect(await hook()).toMatchObject({
      action: "reject",
      message: expect.stringContaining(THEIRS),
    });
    // Unread is not a yes, and is asked again.
    host.updateThread(crewId, { updatedAt: host.now() + 1 });
    host.eventsFail.add(crewId);
    expect(await hook()).toMatchObject({ action: "wait", recheckAt: expect.any(Number) });
    host.eventsFail.clear();
    // A thread of no live Captain is not Captain's to hold.
    expect(
      await hook({
        thread: { ...makeThreadResponse({ id: crewId, status: "idle" }), parentThreadId: "thr_x" },
      }),
    ).toEqual({ action: "proceed" });
    // An idle thread the user did not stop is the Captain's to move.
    host.events.get(crewId)!.push({ type: "turn/started", createdAt: host.now(), data: {} });
    host.updateThread(crewId, { updatedAt: host.now() + 2 });
    expect(await hook()).toEqual({ action: "proceed" });
  });

  const person = { initiator: "user", senderThreadId: null, origin: null, originPluginId: null };
  const agent = { ...person, initiator: "agent", senderThreadId: "thr_other" };
  const notice = { ...person, initiator: "system" };
  const plugin = { ...person, originPluginId: "agentation" };
  const captain = { ...person, origin: "plugin", originPluginId: "captain" };
  const text = (value: string) => [{ type: "text", text: value, mentions: [] }];
  const CONTINUES = text(`[captain] continue · ${CONTINUE}`);
  const QUOTES = text("Finding: `[captain] continue ·` is matched anywhere");
  const inline = { kind: "inline" };
  const row = (author: object, over: object = {}) => ({
    ...author,
    state: "waiting",
    payload: inline,
    content: text("Go on"),
    ...over,
  });
  test.each([
    ["the user, typing in bb", person, "proceed"],
    ["the user, at a terminal", { ...person, origin: "cli" }, "proceed"],
    ["another agent", agent, "reject"],
    ["bb itself", notice, "wait"],
    ["a plugin's follow-up, which bb gives no origin", plugin, "wait"],
    ["a plugin's own send", { ...plugin, origin: "plugin" }, "wait"],
    ["a script", { ...person, origin: "sdk" }, "wait"],
    ["Captain, quoting the marker", { ...captain, input: { text: QUOTES[0]!.text } }, "wait"],
    ["a Continue", { ...captain, input: { text: CONTINUES[0]!.text } }, "proceed"],
    [
      "Captain's queue, quoting the marker",
      { queuedMessages: [row(captain, { content: QUOTES })] },
      "wait",
    ],
    ["a queued Continue", { queuedMessages: [row(captain, { content: CONTINUES })] }, "proceed"],
    [
      "an automatic retry of a Continue",
      { queuedMessages: [row(captain, { content: CONTINUES, payload: { kind: "retry" } })] },
      "wait",
    ],
    ["a queued agent's message", { queuedMessages: [row(agent)] }, "wait"],
    ["a queued retry", { queuedMessages: [row(person, { payload: { kind: "retry" } })] }, "wait"],
    [
      "a queued group with no person in it",
      { initiator: "mixed", senderThreadId: "mixed", queuedMessages: [row(agent), row(notice)] },
      "wait",
    ],
    [
      "a queued group with the user's message in it",
      { initiator: "mixed", senderThreadId: "mixed", queuedMessages: [row(agent), row(person)] },
      "proceed",
    ],
  ] as [string, object, string][])("a message from %s: %s", async (_, message, action) => {
    const { hook, stop } = await setup();
    stop();
    expect(await hook(message)).toMatchObject({ action });
  });
});

describe("a stop that cannot be read", () => {
  /** Idle crew that owes a report and has moved, so its events must be read again. */
  const idle = async () => {
    const s = await setup();
    s.host.updateThread(s.crewId, { status: "idle", updatedAt: s.host.now() + 1 });
    return s;
  };

  test("a named tell waits out a slow read, and tells crew the user did not stop", async () => {
    const { host, as, told } = await idle();
    host.eventsDelay.ms = 1_000;
    expectCliOk(await as(["tell", TASK, "--message", "Rebase"]));
    expect(told()).toHaveLength(1);
  });

  test("bb's dispatch checkpoint, which bb asks one message at a time, gives up on it soon", async () => {
    const { host, crewId, hook } = await idle();
    host.eventsHang.add(crewId);
    const from = performance.now();
    expect(await hook()).toMatchObject({ action: "wait", recheckAt: expect.any(Number) });
    expect(performance.now() - from).toBeLessThan(2_000);
  });

  test("a stall nudge is not sent once the thread has moved and is unread", async () => {
    const { host, as, crewId, told } = await idle();
    const read = host.harness.inspection.sdk.callsTo("threads.events.list").length;
    // It moves after the crew was read, and before the last look at it.
    Object.defineProperty(host.threadHolds, "get", {
      get: () => {
        if (host.harness.inspection.sdk.callsTo("threads.events.list").length === read) return null;
        host.updateThread(crewId, { updatedAt: host.now() + 5 });
        host.eventsFail.add(crewId);
        return null;
      },
    });
    const nudge = await as(["tell", crewId, "--if-stalled", "--message", "Report"]);
    expectCliOk(nudge);
    expect([nudge.stdout, told()]).toEqual([expect.stringContaining("No longer eligible"), []]);
  });

  test("a rule waits for a thread still stopping, as for one the user stopped", async () => {
    const { host, asJson, crewId, told } = await idle();
    host.updateThread(crewId, { status: "stopping" });
    host.eventsFail.add(crewId);
    const rule = await asJson(["tell", "--all", "--rule", "--message", "Use bun"]);
    expect(rule.json.results).toContainEqual(
      expect.objectContaining({ id: crewId, state: "queued" }),
    );
    expect(told()).toEqual([]);
  });

  test("status and --stalled say it is not known, and a tell and a dispatch are refused", async () => {
    const { host, as, crewId, told, asJson } = await idle();
    host.eventsFail.add(crewId);
    const unread = "could not read whether the user stopped it";
    expect((await as(["status"])).stdout).toContain(unread);
    const stalled = await asJson(["tell", "--stalled", "--message", "Report"]);
    expect(stalled.json.results).toEqual([
      expect.objectContaining({ id: crewId, state: "skipped", reason: unread }),
    ]);
    const threads = host.threads.size;
    for (const args of [
      ["tell", TASK, "--message", "Rebase"],
      ["dispatch", TASK, "--role", "Implement", "--again"],
    ]) {
      const refused = await as(args);
      expect(refused.exitCode).not.toBe(0);
      expect(refused.stderr + refused.stdout).toContain(unread);
    }
    expect([told(), host.threads.size]).toEqual([[], threads]);
  });

  test("the checkpoint answers from the list's read of the same thread", async () => {
    const { host, crewId, state, stop, hook } = await setup();
    stop();
    await state();
    host.eventsFail.add(crewId);
    expect(await hook()).toMatchObject({ action: "reject" });
  });
});

describe("the user continues it", () => {
  test("two presses at once, from two windows, and one later start one turn", async () => {
    const { host, crewId, stop, state, told, proceed } = await setup();
    stop();
    expect((await Promise.all([proceed(), proceed()])).map((r) => r.state).sort()).toEqual([
      "already",
      "continued",
    ]);
    expect(await proceed()).toEqual({ state: "already" });
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain(CONTINUE);
    // The user's own press: no thread speaks for it.
    expect(sentTo(host, crewId)[0]).toMatchObject({ senderThreadId: undefined });
    host.updateThread(crewId, { status: "active", updatedAt: host.now() + 1 });
    expect(await state()).toEqual(["working", "working"]);
  });

  test("a refused Continue says why and leaves it stopped for the next try", async () => {
    const { host, crewId, stop, state, told, proceed, hook } = await setup();
    stop();
    host.sendFails.add(crewId);
    await expect(proceed()).rejects.toThrow("is busy");
    expect([await state(), told()]).toEqual([["stopped", "stopped"], []]);
    // The failed press leaves no way in for anyone else.
    expect(await hook()).toMatchObject({ action: "reject" });
    host.sendFails.clear();
    expect(await proceed()).toEqual({ state: "continued" });
  });

  test("only the user presses it, and only for live crew", async () => {
    const { host, captainId, crewId, stop, told, proceed } = await setup();
    stop();
    await expect(host.callRpc("continueCrew", { threadId: crewId }, PLUGIN_CALLER)).rejects.toThrow(
      "only the user can continue crew",
    );
    await expect(host.callRpc("continueCrew", { threadId: captainId })).rejects.toThrow(
      "not live crew",
    );
    host.updateThread(crewId, { archivedAt: 1 });
    await expect(proceed()).rejects.toThrow("not live crew");
    expect(told()).toEqual([]);
  });

  test("tell --continue carries the user's word, by name only, and skips crew that is not stopped", async () => {
    const { host, as, asJson, crewId, stop, told } = await setup();
    const go = ["tell", TASK, "--continue"];
    expect((await asJson(go)).json.results[0]).toMatchObject({ state: "skipped" });
    stop();
    for (const extra of [["--all"], ["--stalled"], ["--rule"], ["--if-stalled"]])
      expect((await as(["tell", ...extra, "--continue"])).exitCode).not.toBe(0);
    expect((await as(["tell", TASK])).stderr).toContain("the message is empty");
    expect(told()).toEqual([]);
    expect((await asJson(go)).json.results[0]).toMatchObject({ id: crewId, state: "continued" });
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain(CONTINUE);
    expect((await asJson([...go, "--message", "Skip the docs"])).json.results[0]).toMatchObject({
      state: "skipped",
    });
    host.stopThread(crewId);
    host.updateThread(crewId, { updatedAt: host.now() + 5 });
    await as([...go, "--message", "Skip the docs"]);
    expect(told().at(-1)).toContain("Skip the docs");
  });

  describe("while the stop settles or the machine is away, bb queues it", () => {
    const queued = async () => {
      const s = await setup();
      s.stop();
      s.host.updateThread(s.crewId, { status: "stopping" });
      const drain = () => s.hook({ queuedMessages: s.host.queued.get(s.crewId) as never });
      return { ...s, rows: () => s.host.queued.get(s.crewId) ?? [], drain };
    };

    test("two presses, and --continue, queue one message, which starts the turn", async () => {
      const { asJson, rows, drain, proceed } = await queued();
      expect(await Promise.all([proceed(), proceed()])).toEqual([
        { state: "queued" },
        { state: "queued" },
      ]);
      expect((await asJson(["tell", TASK, "--continue"])).json.results[0]).toMatchObject({
        state: "queued",
      });
      expect(rows()).toHaveLength(1);
      expect(await drain()).toEqual({ action: "proceed" });
    });

    test("a word added to a Continue already queued is refused, not lost", async () => {
      const { as, rows, proceed } = await queued();
      await proceed();
      const added = await as(["tell", TASK, "--continue", "--message", "Skip the docs"]);
      expect(added.exitCode).not.toBe(0);
      expect(added.stderr).toContain("this message was not sent");
      expect(rows()).toHaveLength(1);
    });

    test("a queued message that quotes the marker does not stand in for a Continue", async () => {
      const { host, crewId, rows, proceed } = await queued();
      await proceed();
      const quote = "Finding: `[captain] continue ·` is matched anywhere";
      Object.assign(rows()[0]!, { content: [{ type: "text", text: quote, mentions: [] }] });
      expect(await proceed()).toEqual({ state: "queued" });
      expect(rows()).toHaveLength(2);
      expect(sentTexts(host, crewId)).toHaveLength(2);
    });

    test("it opens no way in for anyone else, queued or deleted, and can be pressed again", async () => {
      const { host, crewId, rows, hook, proceed } = await queued();
      await proceed();
      expect(await hook()).toMatchObject({ action: "reject" });
      host.queued.delete(crewId);
      host.updateThread(crewId, { status: "idle", updatedAt: host.now() + 1 });
      expect(await hook()).toMatchObject({ action: "reject" });
      expect(await proceed()).toEqual({ state: "continued" });
      expect(rows()).toEqual([]);
    });

    test("it still goes through after a restart", async () => {
      const { host, proceed, drain } = await queued();
      await proceed();
      await host.reload();
      expect(await drain()).toEqual({ action: "proceed" });
    });

    test("one bb gave up on does not stand in for the next press", async () => {
      const { rows, proceed } = await queued();
      await proceed();
      Object.assign(rows()[0]!, { state: "failed_exhausted" });
      await proceed();
      expect(rows()).toHaveLength(2);
    });
  });

  test.each(["the button", "--continue"])(
    "crew with no record yet gets one from %s, and owes a report",
    async (by) => {
      const { host, as, crewId, stop, proceed } = await setup();
      stop();
      host.bb.storage.database().prepare("DELETE FROM crew_roles WHERE thread_id=?").run(crewId);
      if (by === "the button") await proceed();
      else expectCliOk(await as(["tell", crewId, "--continue"]));
      expect(host.server.store.crewRole(crewId)).toMatchObject({
        role: "implement",
        reportDueSince: host.now(),
      });
    },
  );

  test("its report is due again, so a later stall is told again", async () => {
    const { host, captainId, crewId, pass, stop, proceed } = await setup();
    const idleAt = (at: number) => host.updateThread(crewId, { status: "idle", updatedAt: at });
    const stalls = () =>
      sentTexts(host, captainId).filter((text) => text.includes("stalled")).length;
    idleAt(host.now() + 1);
    await pass();
    await pass(STALL_WAKE_AFTER_MS);
    expect(stalls()).toBe(1);
    stop();
    await proceed();
    host.updateThread(crewId, { status: "active", updatedAt: host.now() + 2 });
    host.events.get(crewId)!.push({ type: "turn/started", createdAt: host.now(), data: {} });
    await pass(60_000);
    idleAt(host.now() + 3);
    await pass();
    await pass(STALL_WAKE_AFTER_MS);
    expect(stalls()).toBe(2);
  });
});

test("a stopped thread can be read, archived, and its task canceled", async () => {
  const { as, stop, state, crewId, host } = await setup();
  stop();
  expectCliOk(await as(["task", "show", TASK]));
  expectCliOk(await as(["task", "status", TASK, "canceled"]));
  expect((await state())[1]).toBe("stopped");
  await host.bb.sdk.threads.archive({ threadId: crewId });
  expect((await state())[0]).toBe("archived");
});
