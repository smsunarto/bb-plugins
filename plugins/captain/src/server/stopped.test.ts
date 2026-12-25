import { describe, expect, test } from "vitest";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { CrewRoster } from "../contract/rpc.ts";
import { STALL_WAKE_AFTER_MS } from "./check.ts";
import {
  captainSession,
  expectCliOk,
  fireRoutine,
  PLUGIN_CALLER,
  sentTexts,
  sentTo,
  wireRoutineRun,
} from "../../test/test-host.ts";

const TASK = "BBPLUGINS-1";
const OTHER = "BBPLUGINS-2";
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
    await host.server.check.pass();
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
    await as(["tell", "--stalled", "--message", "Report"]);
    expectCliOk(await as(["tell", crewId, "--if-stalled", "--message", "Report"]));
    const rule = await asJson(["tell", "--all", "--rule", "--message", "Use bun"]);
    expect(rule.json.results).toContainEqual(
      expect.objectContaining({ id: crewId, state: "queued" }),
    );
    expect(told()).toEqual([]);
    await proceed();
    expect(told()).toHaveLength(1);
    expect(told()[0]).toMatch(/Use bun[\s\S]*Continue where you stopped/u);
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
    const { host, crewId, hook, stop, state } = await setup();
    expect(await hook({ attempt: "join-turn" })).toEqual({ action: "proceed" });
    stop();
    const row = { initiator: "agent" as const };
    // `bb thread tell` from any agent, and another plugin's message with no sender.
    expect(await hook()).toMatchObject({
      action: "reject",
      message: expect.stringContaining(THEIRS),
    });
    expect(
      await hook({
        initiator: "user",
        senderThreadId: null,
        origin: "plugin",
        originPluginId: "automations",
      }),
    ).toMatchObject({ action: "reject" });
    // bb's own notices, and a row queued before the stop, wait for the user.
    expect(await hook({ initiator: "system", senderThreadId: null })).toMatchObject({
      action: "wait",
    });
    expect(await hook({ queuedMessages: [row] })).toMatchObject({ action: "wait" });
    // The user types in the thread, or sends from a terminal.
    for (const origin of [null, "cli"] as const)
      expect(await hook({ initiator: "user", senderThreadId: null, origin })).toEqual({
        action: "proceed",
      });
    // Unread is not a yes, and is asked again.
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
    expect(await hook()).toEqual({ action: "proceed" });
    expect(await state()).toBeDefined();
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

  test("a Continue bb had to queue keeps its way in until the thread runs", async () => {
    const { host, crewId, stop, hook, proceed } = await setup();
    stop();
    host.harness.sdk.stub("threads.send", async () => ({ ok: true, delivery: "queued" }) as never);
    await proceed();
    const row = { queuedMessages: [{}], initiator: "user", origin: "plugin" } as const;
    expect(await hook(row as never)).toEqual({ action: "proceed" });
    await host.emitThread("thread.active", { id: crewId });
    expect(await hook(row as never)).toMatchObject({ action: "wait" });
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
