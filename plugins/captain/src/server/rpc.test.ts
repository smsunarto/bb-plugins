import { run } from "../../test/run.ts";
import { describe, expect, test, vi } from "vite-plus/test";
import { captainContract, crewTag, type RoutineRow } from "../contract/rpc.ts";
import { routinesTag } from "../core/routines.ts";
import { ANSWER_CASES } from "../../test/answer-cases.ts";
import {
  captainHost,
  captainSession,
  deferred,
  firstResult,
  newCaptain,
  pendingInteraction,
  seedCrewRole,
  seedIssueThread,
  wireRoutineRun,
  type CaptainHost,
} from "../../test/test-host.ts";

type Items = { items: Record<string, unknown>[] };

const T1 = "BBP-1";
const T2 = "BBP-2";
const CACHE_ASK = "Pick the cache backend";

/** A Captain over bb-plugins with two tasks and one decision ask, a1, on BBP-1. */
async function bannerHost() {
  const session = await captainSession({
    tasks: [
      { key: T1, title: "Render PR images" },
      { key: T2, title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, as, rpc } = session;
  const openAsk = (title: string, opts: string[], detail: string, task = T2) =>
    as(["ask", title, "--task", task, ...opts.flatMap((o) => ["--option", o]), "--detail", detail]);
  const ask = await openAsk(CACHE_ASK, ["Redis", "SQLite"], "Builds re-download deps.", T1);
  if (ask.exitCode !== 0) throw new Error(ask.stderr);
  const cli = (args: string[]) => host.runCli(args);
  const resolve = (answer?: string, askId = "a1") =>
    rpc<{ state: string; warnings: string[] }>(
      "resolveAsk",
      answer === undefined ? { askId } : { askId, answer },
    );
  const defer = (key: string, action: "later" | "skip", until?: number | null) =>
    rpc("defer", { captainId, key, action, ...(until !== undefined && { until }) });
  const shownAnswer = async (askId = "a1") =>
    firstResult(await cli(["ask", "show", askId, "--json"]))["answer"] as string;
  const blockCrew = async (key: string, id: string, title = "Approve") => {
    const thread = await session.dispatch(key);
    host.updateThread(thread, { status: "idle", hasPendingInteraction: true });
    host.interactions.set(thread, [pendingInteraction(thread, id, title)]);
    return thread;
  };
  return {
    ...session,
    openAsk,
    asks: async () => (await rpc<Items>("asks", { captainId })).items,
    crew: async () => (await rpc<Items>("crew", { captainId })).items,
    needsYou: (keys = [captainId]) => rpc("needsYou", { keys }),
    cli,
    resolve,
    defer,
    shownAnswer,
    blockCrew,
  };
}

describe("answering from the banner", () => {
  test.each(ANSWER_CASES)(
    "the resolveAsk schema gives the rule's own reason: $name",
    async (each) => {
      const r = await captainContract.resolveAsk.input["~standard"].validate({
        askId: "a1",
        answer: each.raw,
      });
      const issues = "issues" in r ? (r.issues ?? []) : [];
      expect(issues.map((i) => i.message)).toEqual("stored" in each ? [] : [each.refusal]);
    },
  );
});

describe("Later and Skip", () => {
  test("Later snoozes default or exact until, Skip orders at back, null unsnoozes, and bad args refuse", async () => {
    const { host, defer, asks } = await bannerHost();
    expect(await defer("ask:a1", "later")).toEqual({
      snoozedUntil: host.now() + 3_600_000,
      skipOrder: null,
    });
    const at = host.now() + 3 * 86_400_000;
    expect(await defer("ask:a1", "later", at)).toEqual({ snoozedUntil: at, skipOrder: null });
    host.setNow(host.now() + 5);
    await defer("ask:a1", "skip");
    expect(await asks()).toMatchObject([{ snoozedUntil: at, skipOrder: host.now() }]);
    expect(await defer("ask:a1", "later", null)).toEqual({
      snoozedUntil: null,
      skipOrder: host.now(),
    });
    expect(await asks()).toMatchObject([{ snoozedUntil: null }]);
    for (const [key, action, until, err] of [
      ["ask:a1", "later", host.now() - 1, /future/u],
      ["ask:a1", "later", host.now() + 400 * 86_400_000, /within a year/u],
      ["ask:a1", "skip", at, /skip/u],
      ["stall:thr_x:1", "later", undefined, undefined],
    ] as const)
      await expect(defer(key, action, until)).rejects.toThrow(err);
  });
});

describe("the sidebar's Needs you count", () => {
  test("a crew never listed is read again within seconds, past a change that drops the read", async () => {
    const { host, captainId, blockCrew, needsYou, invalidations } = await bannerHost();
    await blockCrew(T2, "int_1");
    host.unlisted.add(captainId);
    const lists = () => host.sdkCalls("threads.list").length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      // The ask is known, the crew's question not yet.
      expect(await needsYou()).toEqual({ [captainId]: 1 });
      const hold = deferred();
      const before = lists();
      host.threadHolds.list = hold.promise;
      await vi.advanceTimersByTimeAsync(2_500);
      expect(lists()).toBe(before + 1);
      await host.emitThread("thread.active", { id: captainId, status: "active" });
      host.threadHolds.list = null;
      hold.resolve();
      host.unlisted.delete(captainId);
      const beforeInv = invalidations().length;
      await vi.advanceTimersByTimeAsync(2_500);
      expect(lists()).toBe(before + 2);
      expect(invalidations().slice(beforeInv)).toContain(crewTag(captainId));
      expect(await needsYou()).toEqual({ [captainId]: 2 });
      const known = lists();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(lists()).toBe(known);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("New Captain from the app", () => {
  test("a refusal names every blocker and starts nothing", async () => {
    const host = await captainHost();
    for (const [name, repos, reasons] of [
      [
        "  ",
        [],
        ["a Captain name is one line of 1 to 80 characters", "a Captain directs at least one repo"],
      ],
      ["Plugins", ["proj_gone"], ['no bb project is "proj_gone"']],
    ] as const) {
      expect(await host.callRpc("newCaptain", { name, repos: [...repos] })).toEqual({
        ok: false,
        blockers: reasons.map((reason) => expect.objectContaining({ reason })),
      });
    }
    expect(await host.callRpc("captains", {})).toEqual({ ids: [] });
  });
});

const SWEEP = {
  name: "Stalled crew sweep",
  instruction: "Nudge stalled crew.",
  schedule: { cron: "0 9 * * 1-5", timezone: "UTC" },
};
const firstAuto = (host: CaptainHost) => [...host.automations.rows.values()][0];
const createDirect = (host: CaptainHost, captainId: string, patch: Partial<typeof SWEEP> = {}) =>
  run(host.server.routines.create(host.server.store.captain(captainId)!, { ...SWEEP, ...patch }));

type SaveRes = {
  ok: boolean;
  stale?: boolean;
  routine?: { id: string; updatedAt: number; name?: string };
  blockers?: { reason: string }[];
};

async function routinesHost(seed?: "save" | "direct") {
  const session = await captainSession({ clearRoutines: true });
  const { host, captainId, rpc } = session;
  const list = async () =>
    (await rpc<{ routines: RoutineRow[] }>("routines", { captainId })).routines;
  const listFirst = async () => (await list())[0];
  const save = (patch: Record<string, unknown> = {}, routineId?: string, updatedAt?: number) =>
    rpc<SaveRes>("saveRoutine", {
      captainId,
      routine: { ...SWEEP, ...patch },
      ...(routineId !== undefined && { routineId }),
      ...(updatedAt !== undefined && { updatedAt }),
    });
  const saveOk = async (...args: Parameters<typeof save>) => {
    const res = await save(...args);
    expect(res.ok).toBe(true);
    return res.routine!;
  };
  const act = (action: "pause" | "resume" | "run" | "delete", routineId = "r1", cap = captainId) =>
    rpc<{ runId: string | null; requestedAt: number }>("routineAction", {
      captainId: cap,
      routineId,
      action,
    });
  const seeded =
    seed === "save"
      ? await saveOk()
      : seed === "direct"
        ? await createDirect(host, captainId)
        : null;
  const enabled = async () => (await listFirst())?.automation?.enabled;
  return { ...session, list, listFirst, enabled, save, saveOk, act, seeded };
}

async function withHeldGets(
  host: CaptainHost,
  fn: (old: () => void, followup: () => void, reads: () => number) => Promise<void>,
) {
  const [old, followup] = [deferred(), deferred()];
  let reads = 0;
  const call = host.automations.call;
  host.automations.call = async (method, input) => {
    const read = method === "automations_get" ? ++reads : 0;
    const result = await call(method, input);
    if (read === 1) await old.promise;
    if (read >= 3) await followup.promise;
    return result;
  };
  try {
    await fn(old.resolve, followup.resolve, () => reads);
  } finally {
    old.resolve();
    followup.resolve();
  }
}

describe("the Overview's routines", () => {
  test("saveRoutine, updates, cross-Captain refusal, routineAction, cache publish, and routineRuns work end to end", async () => {
    const { host, captainId, rpc, list, enabled, saveOk, act } = await routinesHost();
    expect(await saveOk()).toMatchObject({ id: "r1", name: SWEEP.name });
    expect(await list()).toMatchObject([
      { id: "r1", when: "Every weekday at 9:00 AM", automation: { enabled: true } },
    ]);
    expect(host.automations.rows.size).toBe(1);

    await saveOk({ schedule: { cron: "0 16 * * 5", timezone: "Europe/Berlin" } }, "r1");
    expect(firstAuto(host)?.trigger).toMatchObject({
      cron: "0 16 * * 5",
      timezone: "Europe/Berlin",
    });

    const autoId = firstAuto(host)!.id;
    const other = await newCaptain(host, ["--name", "Rampage", "--repo", "rampage"]);
    await expect(act("delete", "r1", other)).rejects.toThrow(/has no routine r1/);
    await expect(rpc("routineRuns", { captainId: other, routineId: "r1" })).rejects.toThrow(
      /has no routine r1/,
    );
    expect(host.server.store.routinesOf(captainId)).toHaveLength(1);

    const beforeInv = host.rpcInvalidations().length;
    // The service publishes before the RPC caches its result; the cache change publishes too.
    await act("pause");
    const hits = host
      .rpcInvalidations()
      .slice(beforeInv)
      .filter((e) => e?.includes(routinesTag(captainId)));
    expect(hits.length).toBeGreaterThanOrEqual(2);
    expect(await enabled()).toBe(false);
    await act("resume");
    expect(await enabled()).toBe(true);

    wireRoutineRun(host);
    const testRun = await act("run");
    expect(testRun).toEqual({ runId: expect.stringMatching(/^arun_/u), requestedAt: host.now() });
    const runs = async (runId?: string | null) =>
      (
        await rpc<{ runs: unknown[] }>("routineRuns", {
          captainId,
          routineId: "r1",
          ...(runId !== undefined && { runId }),
        })
      ).runs;
    await vi.waitFor(async () => expect(await runs()).toHaveLength(1));
    expect(await runs()).toMatchObject([
      { routineId: "r1", trigger: "test", status: "sent", automationRunId: testRun.runId },
    ]);
    expect(await runs(testRun.runId)).toEqual([(await runs())[0]]);
    expect(await runs("arun_missing")).toEqual([]);
    await act("delete");
    expect(await list()).toEqual([]);
    expect(host.automations.rows.has(autoId)).toBe(false);
  });

  test("a save from a stale revision is refused and changes nothing", async () => {
    const { host, listFirst, save, saveOk, seeded } = await routinesHost("save");
    const opened = seeded!.updatedAt;
    host.setNow(host.now() + 1_000);
    // Another client changes the cron.
    await saveOk({ schedule: { cron: "0 16 * * 5", timezone: "UTC" } }, "r1", opened);
    // This client still holds the original cron and renames.
    expect(await save({ name: "Renamed" }, "r1", opened)).toMatchObject({ ok: false, stale: true });
    expect(await listFirst()).toMatchObject({
      name: SWEEP.name,
      schedule: { cron: "0 16 * * 5", timezone: "UTC" },
    });
  });

  test("a delayed Active read cannot overwrite a newer pause", async () => {
    const { host, listFirst, enabled, act } = await routinesHost("save");
    await withHeldGets(host, async (old, _followup, reads) => {
      await listFirst();
      await vi.waitFor(() => expect(reads()).toBe(1));
      await act("pause");
      expect(await enabled()).toBe(false);
      old();
      await vi.waitFor(() => expect(reads()).toBeGreaterThanOrEqual(3));
      expect(await enabled()).toBe(false);
    });
  });
});

describe("crewRoster", () => {
  test("the menu and roster read a whole crew without per-thread SQLite queries", async () => {
    const { host, captainId, rpc } = await captainSession();
    const task = host.addTask("BBP-90");
    const keys = Array.from({ length: 32 }, (_, i) => {
      const id = `thr_member${i}`;
      host.addThread({ id, parentThreadId: captainId, status: "active" });
      seedCrewRole(host.server.store, captainId, { threadId: id, reportDueSince: 1000 });
      seedIssueThread(host.server.store, captainId, {
        threadId: id,
        taskId: task.id,
        taskKey: task.key,
      });
      return id;
    });
    // Count executions including statements prepared at startup.
    const proto: ReturnType<ReturnType<typeof host.bb.storage.database>["prepare"]> =
      Object.getPrototypeOf(host.bb.storage.database().prepare("SELECT 1"));
    const [gets, lists] = [vi.spyOn(proto, "get"), vi.spyOn(proto, "all")];
    try {
      expect(await rpc("crewOf", { keys })).toEqual(
        Object.fromEntries(keys.map((id) => [id, captainId])),
      );
      const roster = await rpc<{ members: { role: string }[] }>("crewRoster", { captainId });
      expect(roster.members.map((m) => m.role)).toEqual(keys.map(() => "Implement"));
      expect(gets.mock.calls.length + lists.mock.calls.length).toBeLessThan(20);
    } finally {
      gets.mockRestore();
      lists.mockRestore();
    }
  });
});
