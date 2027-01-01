import { describe, expect, test } from "vite-plus/test";
import { makeMessageDispatchHookContext, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { CrewRoster } from "../contract/rpc.ts";
import {
  captainSession,
  fireRoutine,
  PLUGIN_CALLER,
  sentTexts,
  wireRoutineRun,
  runPass,
} from "../../test/test-host.ts";

const TASK = "BBP-1";
const OTHER = "BBP-2";
const CONTINUE = "Continue where you stopped.";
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
});

describe("a stop that cannot be read", () => {
  /** Idle crew that owes a report and has moved, so its events must be read again. */
  const idle = async () => {
    const s = await setup();
    s.host.updateThread(s.crewId, { status: "idle", updatedAt: s.host.now() + 1 });
    return s;
  };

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
});
