import { describe, expect, test } from "vite-plus/test";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { CrewRoster } from "../contract/rpc.ts";
import {
  captainSession,
  expectCliOk,
  fireRoutine,
  PLUGIN_CALLER,
  sentTexts,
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

describe("nothing but the user wakes stopped crew", () => {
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
});

describe("a stop that cannot be read", () => {
  /** Idle crew that owes a report and has moved, so its events must be read again. */
  const idle = async () => {
    const s = await setup();
    s.host.updateThread(s.crewId, { status: "idle", updatedAt: s.host.now() + 1 });
    return s;
  };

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
});

describe("the user continues it", () => {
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

    test("a word added to a Continue already queued is refused, not lost", async () => {
      const { as, rows, proceed } = await queued();
      await proceed();
      const added = await as(["tell", TASK, "--continue", "--message", "Skip the docs"]);
      expect(added.exitCode).not.toBe(0);
      expect(added.stderr).toContain("this message was not sent");
      expect(rows()).toHaveLength(1);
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
