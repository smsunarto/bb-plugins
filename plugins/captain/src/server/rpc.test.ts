import { run } from "../../test/run.ts";
import { describe, expect, test, vi } from "vite-plus/test";
import { captainContract, crewTag, type RoutineRow } from "../contract/rpc.ts";
import { routinesTag } from "../core/routines.ts";
import { ANSWER_MAX_ATTEMPTS } from "./asks.ts";
import { ANSWER_CASES } from "../../test/answer-cases.ts";
import {
  captainHost,
  captainSession,
  deferred,
  expectCliOk,
  firstResult,
  gateAutomations,
  newCaptain,
  pendingInteraction,
  seedCrewRole,
  seedIssueThread,
  wireRoutineRun,
  type CaptainHost,
} from "../../test/test-host.ts";

type Items = { items: Record<string, unknown>[] };

/** A typed answer of exactly `length` characters over several lines. */
function longAnswer(length: number): string {
  const first =
    "Keep the cache local because the shared workspace already gives every lane its own checkout and builds stay warm there.";
  const filler = "\nThe next line carries more of the reasoning, word after word.";
  let text = first;
  while (text.length < length) text += filler;
  return text.slice(0, length).trimEnd().padEnd(length, "x");
}

const T1 = "BBP-1";
const T2 = "BBP-2";
const CACHE_ASK = "Pick the cache backend";
const tick = () => new Promise<void>((r) => setImmediate(r));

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

async function expectInvalidated<T>(
  invs: () => (string | null)[],
  tag: string,
  fn: () => Promise<T>,
  wait = false,
): Promise<T> {
  const before = invs().length;
  const result = await fn();
  const check = () => expect(invs().slice(before)).toContain(tag);
  if (wait) await vi.waitFor(check);
  else check();
  return result;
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

  test("a long answer's undelivered health row previews it, and Retry sends it whole by id", async () => {
    const { host, captainId, resolve, as, asks } = await bannerHost();
    host.sendFails.add(captainId);
    const answer = longAnswer(1_000);
    for (let i = 0; i < ANSWER_MAX_ATTEMPTS; i += 1) await resolve(answer);
    const status = await as(["status", "--all"]);
    expect(status.stdout).toContain("retry: bb captain ask resolve a1");
    expect(status.stdout).not.toContain(answer.slice(0, 200));
    // The banner's Retry names the ask; the server sends its recorded answer.
    expect(await asks()).toMatchObject([
      { kind: "health", action: { kind: "retry-answer", askId: "a1" } },
    ]);
    host.sendFails.delete(captainId);
    await resolve();
    expect(await asks()).toEqual([]);
    expect(host.sent.at(-1)?.text).toContain("(full answer: bb captain ask show a1)");
  });
});

describe("option details", () => {
  test("option details are served and overlong details refused", async () => {
    const { host, openAsk, asks } = await bannerHost();
    const bad = await openAsk(
      "Pick the Unity seat",
      [`Studio | ${"x".repeat(121)}`, "Personal"],
      "Why.",
    );
    expect(bad.exitCode).not.toBe(0);
    expect(bad.stdout + bad.stderr).toContain("option 1's detail");

    const detail = "Uses a team seat, billed monthly";
    expectCliOk(
      await openAsk("Pick the Unity seat", [`Studio | ${detail}`, "Personal"], "License."),
    );
    const items = await asks();
    expect(items.find((i) => i["id"] === "a2")).toMatchObject({
      options: ["Studio", "Personal"],
      optionDetails: [detail, null],
    });
    // Only the label counts toward the 12 columns; the first ask has no details at all.
    expect(items[0]).not.toHaveProperty("optionDetails");
    expect(host.tasks.comments.at(-1)?.body ?? "").toContain(`1. Studio (recommended) — ${detail}`);
  });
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

  test("a blocked row keeps Later in notices, refreshes crew, and unsnoozes with null", async () => {
    const { host, captainId, defer, crew, blockCrew, invalidations } = await bannerHost();
    await blockCrew(T2, "int_9");
    await expectInvalidated(invalidations, crewTag(captainId), () =>
      defer("blocked:int_9", "later"),
    );
    expect(await crew()).toMatchObject([
      { key: "blocked:int_9", snoozedUntil: host.now() + 3_600_000 },
    ]);
    await defer("blocked:int_9", "later", null);
    expect(await crew()).toMatchObject([{ key: "blocked:int_9", snoozedUntil: null }]);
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

  test("a crew bb never lists is not read for more than a minute with nobody watching", async () => {
    const { host, captainId, needsYou, invalidations } = await bannerHost();
    host.unlisted.add(captainId);
    const lists = () => host.sdkCalls("threads.list").length;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const told = invalidations().length;
      expect(await needsYou()).toEqual({ [captainId]: 1 });
      const first = lists();
      await vi.advanceTimersByTimeAsync(20_000);
      expect(lists()).toBeGreaterThanOrEqual(first + 9);
      await vi.advanceTimersByTimeAsync(45_000);
      const last = lists();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(lists()).toBe(last);
      // A later read is one read, not another minute of them.
      expect(await needsYou()).toEqual({ [captainId]: 1 });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(lists()).toBe(last + 1);
      expect(invalidations()).toHaveLength(told);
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

  test("a queued rename uses the committed name after a failed reservation rolls back", async () => {
    const { host, save, seeded } = await routinesHost("save");
    const { release } = gateAutomations(host, ["automations_update"]);
    host.automations.failNext.add("automations_update");
    const rename = () => save({ name: "Renamed" }, "r1", seeded!.updatedAt);
    const first = rename();
    await vi.waitFor(() => expect(host.automations.inFlight).toBe(1));
    expect(host.server.store.routine("r1")?.name).toBe("Renamed");
    const second = rename();
    await tick();
    release();
    await expect(first).resolves.toMatchObject({ ok: false, stale: false });
    await expect(second).resolves.toMatchObject({ ok: true, routine: { name: "Renamed" } });
    expect(firstAuto(host)?.name).toContain("Renamed");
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

  test("a cold load of twenty schedules publishes one tag, and unchanged refreshes skip per-routine lookups", async () => {
    const { host, captainId, list, invalidations } = await routinesHost();
    for (let i = 0; i < 20; i += 1) await createDirect(host, captainId, { name: `Sweep ${i}` });
    const { release } = gateAutomations(host);
    const before = invalidations().length;
    expect((await list()).every((row) => row.scheduleLoading)).toBe(true);
    release();
    await vi.waitFor(() => expect(invalidations().length).toBeGreaterThan(before));
    expect(
      invalidations()
        .slice(before)
        .filter((t) => t === routinesTag(captainId)),
    ).toHaveLength(1);
    expect((await list()).every((row) => !row.scheduleLoading)).toBe(true);

    const lookups = vi.spyOn(host.server.store, "routine");
    const callsBefore = host.automations.calls.length;
    expect((await list()).every((row) => !row.scheduleLoading)).toBe(true);
    await tick();
    expect(
      host.automations.calls.slice(callsBefore).filter((c) => c.method === "automations_get"),
    ).toHaveLength(20);
    expect(lookups).not.toHaveBeenCalled();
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

describe("zero-arg RPC inputs and removed methods", () => {
  test("ladders, captains, hiddenCaptains and homeProjects accept both {} and null, reject unknown keys, and removed icon RPCs return unknown_method", async () => {
    const { captainId, rpc } = await bannerHost();
    for (const method of ["ladders", "captains", "hiddenCaptains", "homeProjects"] as const) {
      expect(await rpc(method, null)).toEqual(await rpc(method, {}));
      await expect(rpc(method, { unexpected: true })).rejects.toThrow(
        /rpc input validation failed/u,
      );
    }
    expect(await rpc("captains", null)).toEqual({ ids: [captainId] });
    expect(await rpc("hiddenCaptains", null)).toEqual({ ids: [] });
    await expect(rpc("captainIcons")).rejects.toMatchObject({ code: "unknown_method" });
    await expect(rpc("setIcon", { captainId, icon: null })).rejects.toMatchObject({
      code: "unknown_method",
    });
    expect(await rpc("captains")).toEqual({ ids: [captainId] });
  });
});
