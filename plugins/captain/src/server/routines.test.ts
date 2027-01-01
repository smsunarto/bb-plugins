import { run, settle } from "../../test/run.ts";
import { ROUTINES_PER_CAPTAIN, routinesTag } from "../core/routines.ts";
import { describe, expect, test, vi } from "vite-plus/test";
import { ROUTINE_ENV, ROUTINE_SCRIPT } from "./automations-client.ts";
import { bodyHash, DEFAULT_ROUTINES, planDefaultRefresh } from "./default-routines.ts";
import { Refusal } from "./output.ts";
import { drivePreview, type RoutineOwner } from "./routines.ts";
import type { Repo } from "./store/index.ts";
import {
  captainHost,
  captainSession,
  deferred,
  expectCliOk,
  fireRoutine,
  gateAutomations,
  queuedRow,
  sentTo,
  sleep,
  wireRoutineRun,
  type CaptainHost,
  type FakeOptions,
  runPass,
} from "../../test/test-host.ts";

const SWEEP = {
  name: "Stalled crew sweep",
  instruction: "Run bb captain status --all and nudge stalled crew.",
  schedule: { cron: "0 9 * * 1-5", timezone: "UTC" },
};
const DONE = { complete: true, warnings: [] };
type RoutineRef = { id: string; automationId: string | null };

async function emitThread(
  host: CaptainHost,
  event: "thread.archived" | "thread.unarchived" | "thread.deleted",
  threadId: string,
  archivedAt: number | null = 5_000,
) {
  if (event !== "thread.deleted") host.updateThread(threadId, { archivedAt });
  await host.emitThread(event, { id: threadId, archivedAt });
}

const tick = () => new Promise<void>((r) => setImmediate(r));
const autoCalls = (h: CaptainHost, method: string) =>
  h.automations.calls.filter((c) => c.method === method);
const getReads = (h: CaptainHost) =>
  autoCalls(h, "automations_get").map((c) => (c.input as { automationId: string }).automationId);
const setMaint = (h: CaptainHost, on: boolean) =>
  h.server.store.setMaintenance(on, "operator", h.now(), null);
const allPaused = (rows: CaptainHost["automations"]["rows"]) =>
  [...rows.values()].every((r) => !r.enabled);
const routineSends = (h: CaptainHost, id: string) =>
  sentTo(h, id).filter((s) => s.text.startsWith("[captain] routine"));
const IN_FLIGHT = { state: "skipped", run: { reason: "previous delivery in flight" } };

type SweepPatch = Omit<Partial<typeof SWEEP>, "schedule"> & {
  schedule?: typeof SWEEP.schedule | { at: number };
};

async function routineHost(options: FakeOptions = {}) {
  const { host, captainId } = await captainSession({ ...options, clearRoutines: true });
  const { threadId, name, homeProjectId } = host.server.store.captain(captainId)!;
  const owner: RoutineOwner = { threadId, name, homeProjectId };
  const { routines, store } = host.server;
  const { rows } = host.automations;
  const create = (patch: SweepPatch = {}, opts?: { paused?: boolean }) =>
    run(routines.create(owner, { ...SWEEP, ...patch }, opts));
  const fire = (r: RoutineRef, runId: string | null = null) =>
    fireRoutine(host, r.id, r.automationId!, runId);
  const gate = (methods: string[]) => gateAutomations(host, methods).release;
  const archive = (at = 5_000) => emitThread(host, "thread.archived", captainId, at);
  return { host, captainId, owner, routines, store, rows, create, fire, gate, archive };
}

async function withRoutine(options?: FakeOptions) {
  const ctx = await routineHost(options);
  return { ...ctx, r: await ctx.create() };
}

function seedCaptain(
  host: CaptainHost,
  threadId: string,
  name: string,
  thread?: false | number,
  repos: Repo[] = [],
): RoutineOwner {
  const owner = { threadId, name, homeProjectId: "proj_captains" };
  if (thread !== false)
    host.addThread({
      id: threadId,
      projectId: owner.homeProjectId,
      title: name,
      ...(thread !== undefined && { archivedAt: thread }),
    });
  host.server.store.putCaptain({ ...owner, createdAt: host.now(), repos });
  return owner;
}

async function startHeldFire(busy = true) {
  const ctx = await withRoutine({ threadDeadlineMs: 20 });
  if (busy) ctx.host.busy.add(ctx.captainId);
  const held = deferred();
  ctx.host.threadHolds.send = held.promise;
  await expect(ctx.fire(ctx.r)).rejects.toThrow(/no answer yet/);
  return { ...ctx, release: () => ((ctx.host.threadHolds.send = null), held.resolve()) };
}

describe("create", () => {
  test("makes one script automation in the Captain's home project, and supports paused one-shots", async () => {
    const { host, owner, rows, create } = await routineHost();
    expect(owner.homeProjectId).toBe("proj_captains");
    const view = await create();
    const list = [...rows.values()];
    expect(list).toMatchObject([
      {
        projectId: owner.homeProjectId,
        name: "Captain Plugins · Stalled crew sweep",
        enabled: true,
        trigger: { triggerType: "schedule", cron: "0 9 * * 1-5", timezone: "UTC" },
        execution: { mode: "script", script: ROUTINE_SCRIPT, env: { [ROUTINE_ENV]: view.id } },
      },
    ]);
    expect(ROUTINE_SCRIPT).toContain('captain routine fire "$BB_CAPTAIN_ROUTINE_ID" --automation');
    expect(view).toMatchObject({
      id: "r1",
      automationId: list[0]?.id,
      when: "Every weekday at 9:00 AM",
      automation: { enabled: true },
    });
    const at = host.now() + 60_000;
    const once = await create({ name: "Once", schedule: { at } }, { paused: true });
    const onceRow = rows.get(once.automationId!);
    expect(onceRow?.enabled).toBe(false);
    expect(onceRow?.trigger).toMatchObject({ triggerType: "once", runAt: at });
  });

  test("refuses create when schedule is invalid or Automations fails, storing nothing", async () => {
    const { host, captainId, store, rows, create } = await routineHost();
    await expect(create({ schedule: { at: host.now() - 1 } })).rejects.toThrow(/passed/);
    await expect(create({ schedule: { cron: "*/5 * * * *", timezone: "UTC" } })).rejects.toThrow(
      /every 15 minutes/,
    );
    expect(host.automations.calls).toEqual([]);
    host.automations.refuseCreate = "cron is invalid";
    await expect(create()).rejects.toThrow(/cron is invalid/);
    host.automations.refuseCreate = null;
    host.automations.down = true;
    await expect(create()).rejects.toBeInstanceOf(Refusal);
    expect([store.routinesOf(captainId), rows.size]).toEqual([[], 0]);
  });
});

describe("update and actions", () => {
  test("updates in place, passes through pause/resume/delete, and remakes an externally deleted automation", async () => {
    const { routines, store, rows, r } = await withRoutine();
    const schedule = { cron: "0 10 * * 1", timezone: "Europe/Berlin" };
    const updated = await run(routines.update(r, { name: "Sweep", schedule }));
    expect(rows.size).toBe(1);
    expect(rows.get(r.automationId!)).toMatchObject({
      name: "Captain Plugins · Sweep",
      trigger: schedule,
    });
    expect(updated).toMatchObject({ name: "Sweep", when: "Every Monday at 10:00 AM" });
    expect((await run(routines.act(updated, "pause"))).view?.automation?.enabled).toBe(false);
    expect(rows.get(r.automationId!)?.enabled).toBe(false);
    expect((await run(routines.act(updated, "resume"))).view?.automation?.enabled).toBe(true);

    rows.clear();
    const remade = await run(routines.update(updated, { instruction: "New words" }));
    expect([rows.size, remade.instruction]).toEqual([1, "New words"]);
    expect(remade.automationId).not.toBe(r.automationId);

    await run(routines.act(remade, "delete"));
    expect([rows.size, store.routine(r.id)]).toEqual([0, null]);
  });

  test("a spent one-shot keeps its name editable, re-arms on a new time, and paused one-shots stay paused (finding 4)", async () => {
    const { host, routines, store, rows, create, fire } = await routineHost();
    const created = await create({ schedule: { at: host.now() + 60_000 } });
    const row = rows.get(created.automationId!);
    // The run came and went: Automations disables a once automation after it.
    host.setNow(host.now() + 120_000);
    await fire(created);
    if (row) row.enabled = false;
    expect((await run(routines.view(store.routine(created.id)!))).done).toBe(true);

    const renamed = await run(routines.update(created, { name: "Renamed" }));
    expect([renamed.name, row?.enabled]).toEqual(["Renamed", false]);

    const at = host.now() + 60_000;
    const rearmed = await run(routines.update(renamed, { schedule: { at } }));
    expect(row).toMatchObject({ enabled: true, trigger: { triggerType: "once", runAt: at } });
    expect([rearmed.automation?.enabled, rearmed.done, rows.size]).toEqual([true, false, 1]);
    // The rename sent only the name: the spent trigger would have been refused.
    expect(autoCalls(host, "automations_update")[0]?.input).not.toHaveProperty("trigger");

    // Moving a paused one-shot's time keeps it paused (finding 4).
    const paused = await create({ name: "Paused", schedule: { at } }, { paused: true });
    const moved = await run(routines.update(paused, { schedule: { at: at + 60_000 } }));
    expect([moved.automation?.enabled, rows.get(paused.automationId!)?.enabled]).toEqual([
      false,
      false,
    ]);
  });

  test("an update queued behind a delete is refused and makes nothing (finding 10)", async () => {
    const { routines, rows, r } = await withRoutine();
    const removing = run(routines.act(r, "delete"));
    const updating = run(routines.update(r, { schedule: { cron: "0 10 * * *", timezone: "UTC" } }));
    await removing;
    await expect(updating).rejects.toThrow(/was removed/);
    expect(rows.size).toBe(0);
  });

  test("two renames to one name: the loser's schedule is untouched (finding 11)", async () => {
    const { routines, store, rows, create, r: a } = await withRoutine();
    const b = await create({ name: "Digest" });
    const next = { cron: "0 11 * * *", timezone: "UTC" };
    const results = await Promise.allSettled([
      run(routines.update(a, { name: "Same", schedule: next })),
      run(routines.update(b, { name: "Same", schedule: next })),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const loser = results[0]?.status === "rejected" ? a : b;
    expect(store.routine(loser.id)?.schedule).toEqual(SWEEP.schedule);
    expect(rows.get(loser.automationId!)?.trigger).toMatchObject({ cron: "0 9 * * 1-5" });
  });

  test("archiving a Captain pauses its automations; deleting it removes them", async () => {
    const { host, captainId, store, rows, create, archive } = await withRoutine();
    await create({ name: "Digest" });
    await archive();
    await vi.waitFor(() => expect(allPaused(rows)).toBe(true));
    await emitThread(host, "thread.deleted", captainId);
    await vi.waitFor(() => expect(rows.size).toBe(0));
    expect(store.routinesOf(captainId)).toEqual([]);
  });
});

describe("fire", () => {
  test("refuses mismatched automations, sends valid routines with queue-if-active, records the run, and invalidates once", async () => {
    const { host, captainId, store, fire, r } = await withRoutine();
    await expect(fireRoutine(host, r.id, "auto_old")).rejects.toThrow(/no longer schedules r1/);
    await expect(fireRoutine(host, r.id, "")).rejects.toThrow(Refusal);
    expect([routineSends(host, captainId), store.routineRuns(r.id)]).toEqual([[], []]);

    const inv = host.rpcInvalidations();
    const before = inv.length;
    expect((await fire(r, "arun_x")).state).toBe("sent");
    const [send] = routineSends(host, captainId);
    expect(send?.mode).toBe("queue-if-active");
    expect(send?.text.split("\n")[0]).toBe(
      '[captain] routine r1 "Stalled crew sweep" · scheduled · run ' +
        store.routineRuns(r.id)[0]?.wakeId,
    );
    for (const phrase of [
      SWEEP.instruction,
      "the user did not type it",
      "end the turn with no text",
      "all-clear line such as `Drive clean`",
      "On a `· test` run:",
    ])
      expect(send?.text).toContain(phrase);
    expect(store.routineRuns(r.id)).toMatchObject([
      { trigger: "schedule", status: "sent", reason: null },
    ]);
    expect(
      inv
        .slice(before)
        .flat()
        .filter((t) => t === routinesTag(captainId)),
    ).toHaveLength(1);
  });

  test("refuses an archived Captain and pauses its routines", async () => {
    const { host, captainId, store, rows, create, fire, r } = await withRoutine();
    await create({ name: "Digest" });
    host.updateThread(captainId, { archivedAt: 9_000 });
    await expect(fire(r)).rejects.toThrow(/archived/);
    await vi.waitFor(() => expect(allPaused(rows)).toBe(true));
    expect(routineSends(host, captainId)).toEqual([]);
    expect(store.routineRuns(r.id)).toMatchObject([
      { status: "failed", reason: "Captain archived" },
    ]);
  });

  test("three fires against a busy Captain send two messages and record one skip", async () => {
    const { host, captainId, store, fire, r } = await withRoutine();
    host.busy.add(captainId);
    expect((await fire(r)).state).toBe("queued");
    // The running turn ends; the queued run starts the next one, and the Captain is busy again.
    host.queued.set(captainId, (host.queued.get(captainId) ?? []).slice(1));
    expect((await fire(r)).state).toBe("queued");
    // That run is still waiting behind the turn: this one is skipped.
    expect((await fire(r)).state).toBe("skipped");
    expect(routineSends(host, captainId)).toHaveLength(2);
    const runs = store.routineRuns(r.id);
    expect(runs.map((x) => x.status)).toEqual(["skipped", "queued", "queued"]);
    expect(runs[0]?.reason).toBe("previous run still queued");
  });

  test("another routine's queued message, or a failed row, does not skip this one", async () => {
    const { host, captainId, fire, r } = await withRoutine();
    const turn = { kind: "turn" as const };
    host.queued.set(captainId, [
      queuedRow("qm_1", '[captain] routine r10 "Other" · scheduled', turn),
      {
        ...queuedRow("qm_2", '[captain] routine r1 "Stalled crew sweep" · scheduled', turn),
        state: "failed_exhausted",
      },
    ]);
    expect((await fire(r)).state).toBe("sent");
  });

  test("a Test run records trigger test and stays a test run across a reload (finding 13)", async () => {
    const { host, captainId, routines, store, create, fire, r } = await withRoutine();
    wireRoutineRun(host);
    expect((await run(routines.act(r, "run"))).runId).toMatch(/^arun_/);
    await vi.waitFor(() => expect(routineSends(host, captainId)).toHaveLength(1));
    expect(routineSends(host, captainId)[0]?.text.split("\n")[0]).toContain("· test");
    expect(store.routineRuns(r.id)).toMatchObject([{ trigger: "test" }]);

    host.automations.onRun = null;
    const r2 = await create({ name: "Digest" });
    const { runId } = await run(routines.act(r2, "run"));
    await host.reload();
    await fire(r2, runId);
    expect(routineSends(host, captainId)[1]?.text.split("\n")[0]).toContain("· test");
    expect(host.server.store.routineRuns(r2.id)).toMatchObject([{ trigger: "test" }]);
    expect(host.server.store.routine(r2.id)?.deliveredAt).toBeNull();
  });
});

describe("reconcile", () => {
  test("reschedules a routine whose automation is gone and deletes an orphan", async () => {
    const { host, owner, routines, store, rows, create, r: kept } = await withRoutine();
    const lost = await create({ name: "Digest" });
    const past = await create({ name: "Once", schedule: { at: host.now() + 1_000 } });
    rows.delete(lost.automationId!);
    rows.delete(past.automationId!);
    const addAuto = (id: string, name: string, script: string, routineId: string) =>
      rows.set(id, {
        id,
        projectId: owner.homeProjectId,
        name,
        enabled: true,
        trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
        execution: { mode: "script", script, env: { [ROUTINE_ENV]: routineId } },
        runs: [],
      });
    addAuto("auto_orphan", "Captain Plugins · gone", ROUTINE_SCRIPT, "r99");
    // Copied config with the same env key but its own script: not Captain's to delete.
    addAuto("auto_foreign", "Someone else", "echo hi", "r98");
    host.setNow(host.now() + 5_000);

    expect(await run(routines.reconcile())).toBe(true);
    expect(rows.has("auto_orphan")).toBe(false);
    expect(rows.has("auto_foreign")).toBe(true);
    expect(rows.has(kept.automationId!)).toBe(true);
    const relost = store.routine(lost.id);
    expect(relost?.automationId).not.toBe(lost.automationId);
    expect(rows.has(relost?.automationId as string)).toBe(true);
    // The one-shot's time passed while its automation was gone: it is not made again.
    expect([store.routine(past.id)?.automationId, rows.size]).toEqual([null, 3]);
  });

  test("retries until Automations answers, runs once, and crew check makes no Automations calls (finding 15)", async () => {
    const { host, routines } = await withRoutine();
    host.automations.down = true;
    expect(await run(routines.reconcile())).toBe(false);
    host.automations.down = false;
    expect(await run(routines.reconcile())).toBe(true);
    const calls = host.automations.calls.length;
    expect(await run(routines.reconcile())).toBe(true);
    await runPass(host);
    expect(host.automations.calls.length).toBe(calls);
  });
});

describe("durability", () => {
  test("an unreadable queue skips the run and sends nothing (finding 3)", async () => {
    const { host, captainId, fire, r } = await withRoutine();
    host.harness.sdk.stub("threads.queuedMessages.list", async () => {
      throw new Error("queue read timed out");
    });
    expect(await fire(r)).toMatchObject({
      state: "skipped",
      run: { reason: "queue unreadable" },
    });
    expect(routineSends(host, captainId)).toEqual([]);
  });

  test.each([
    ["repair (finding 8)", "repair"],
    ["delete of a deleted Captain's automation (finding 9)", "delete"],
  ] as const)("a failed %s stays pending and is retried", async (_label, kind) => {
    const { host, captainId, routines, store, rows, r } = await withRoutine();
    if (kind === "repair") {
      rows.delete(r.automationId!);
      host.automations.refuseCreate = "Automations busy";
      expect((await run(routines.maintain())).pending).toBe(true);
      expect(store.cleanups()).toMatchObject([{ kind: "repair", routineId: r.id }]);
      expect(rows.size).toBe(0);
      host.automations.refuseCreate = null;
    } else {
      host.automations.down = true;
      await run(routines.removeCaptain(captainId));
      expect(store.routinesOf(captainId)).toEqual([]);
      expect(store.cleanups()).toMatchObject([{ kind: "delete", automationId: r.automationId }]);
      host.automations.down = false;
    }
    expect((await run(routines.maintain())).pending).toBe(false);
    expect([store.cleanups(), rows.size]).toEqual([[], kind === "repair" ? 1 : 0]);
  });
});

describe("deletes, names and maintenance limits", () => {
  test.each([
    ["while Automations is down retires the routine and keeps the delete", true],
    ["retires the routine locally before Automations answers", false],
  ] as const)("a delete %s", async (_label, down) => {
    const { host, routines, store, rows, gate, r } = await withRoutine();
    let pendingDelete: Promise<unknown> = Promise.resolve();
    let open: (() => void) | null = null;
    if (down) {
      host.automations.down = true;
      await run(routines.act(r, "delete"));
    } else {
      open = gate(["automations_delete"]);
      pendingDelete = run(routines.act(r, "delete"));
      await vi.waitFor(() => expect(host.automations.inFlight).toBe(1));
    }
    // An interruption here leaves no routine to remake, only the delete to retry.
    expect(store.routine(r.id)).toBeNull();
    expect(store.cleanups()).toMatchObject([
      { kind: "delete", automationId: r.automationId, routineId: r.id },
    ]);
    const before = autoCalls(host, "automations_create").length;
    if (down) {
      host.automations.down = false;
      await run(routines.maintain());
    } else {
      open!();
      await pendingDelete;
    }
    expect([rows.size, store.cleanups(), autoCalls(host, "automations_create").length]).toEqual([
      0,
      [],
      before,
    ]);
  });

  test("a pending delete of a routine's automation stops repair from remaking it", async () => {
    const { host, owner, routines, store, rows, r } = await withRoutine();
    const automationId = r.automationId!;
    store.addCleanup(
      { kind: "delete", projectId: owner.homeProjectId, automationId, routineId: r.id },
      "pending",
      1,
    );
    rows.delete(automationId);
    const before = autoCalls(host, "automations_create").length;
    await run(routines.maintain());
    expect(autoCalls(host, "automations_create")).toHaveLength(before);
  });

  test("a delete retry keeps an automation whose script changed since", async () => {
    const { host, routines, store, rows, r } = await withRoutine();
    const row = rows.get(r.automationId!);
    if (!row) throw new Error("no automation");
    host.automations.down = true;
    await run(routines.act(r, "delete"));
    host.automations.down = false;
    row.execution = { ...row.execution, script: "echo someone else's job\n" };
    await run(routines.maintain());
    expect([rows.has(row.id), store.cleanups()]).toEqual([true, []]);
  });

  test.each([
    ["never refuses a create of the same name", "Digest", true],
    ["of a name being renamed away waits, so a failed rename restores it", SWEEP.name, false],
  ] as const)("a rename that fails %s", async (_label, createName, succeeds) => {
    const { host, routines, store, rows, create, gate, r: first } = await withRoutine();
    const open = gate(["automations_update"]);
    const renaming = run(routines.update(first, { name: "Digest" }));
    await vi.waitFor(() => expect(host.automations.inFlight).toBe(1));
    host.automations.failNext.add("automations_update");
    // Waits for the rename: for "Digest", its reservation must not refuse this create.
    const creating = create({ name: createName });
    open();
    await expect(renaming).rejects.toThrow();
    if (succeeds) expect((await creating).name).toBe(createName);
    else await expect(creating).rejects.toThrow();
    expect(store.routine(first.id)?.name).toBe(SWEEP.name);
    if (!succeeds) expect(rows.get(first.automationId!)?.name).toContain(SWEEP.name);
  });

  test("a send past fire's deadline keeps its guard and records its outcome", async () => {
    const { host, captainId, store, r, fire, release } = await startHeldFire();
    // The queue is still empty: only the guard stops a second message.
    host.setNow(host.now() + 1_000);
    expect((await fire(r)).state).toBe("skipped");
    release();
    await vi.waitFor(() => expect(store.routineRuns(r.id)).toHaveLength(2));
    expect(routineSends(host, captainId)).toHaveLength(1);
    expect(host.queued.get(captainId)).toHaveLength(1);
    expect(store.routineRuns(r.id).map((x) => [x.status, x.reason])).toEqual([
      ["queued", null],
      ["skipped", "previous delivery in flight"],
    ]);
    expect(store.routineRuns(r.id, 1)[0]?.at).toBe(host.now());
  });

  test.each(["the old instance", "the next instance"] as const)(
    "with two instances loaded, a send %s has under way holds back the other and is recorded once",
    async (sender) => {
      const { host, captainId, store, r } = await withRoutine({ threadDeadlineMs: 20 });
      // bb loads the next instance before it unloads this one.
      const old = host.server;
      const next = await host.startNext();
      const [first, second] = sender === "the old instance" ? [old, next] : [next, old];
      const fire = (server: typeof old) =>
        run(server.routines.fire(r.id, { automationId: r.automationId!, runId: null }));
      const held = deferred();
      host.threadHolds.send = held.promise;
      await expect(fire(first)).rejects.toThrow(/no answer yet/);

      // bb's queue does not show the message yet: only the shared claim holds this one back.
      expect(await fire(second)).toMatchObject(IN_FLIGHT);
      host.threadHolds.send = null;
      held.resolve();
      await vi.waitFor(() => expect(store.routineRuns(r.id)).toHaveLength(2));
      await settle();
      expect(
        store
          .routineRuns(r.id)
          .map((each) => each.status)
          .sort(),
      ).toEqual(["sent", "skipped"]);
      expect(routineSends(host, captainId)).toHaveLength(1);
      // The claim is free again in both.
      expect((await fire(second)).state).toBe("sent");
      expect((await fire(first)).state).toBe("sent");
    },
  );

  test("a reload preserves an outstanding send and records it on the current plugin", async () => {
    const { host, captainId, r, fire, release } = await startHeldFire();
    try {
      await host.reload();
      expect(await fire(r)).toMatchObject(IN_FLIGHT);
    } finally {
      release();
    }
    await vi.waitFor(() => expect(host.server.store.routineRuns(r.id)).toHaveLength(2));
    expect(host.queued.get(captainId)).toHaveLength(1);
  });

  test("a send that settles between plugin generations is recorded once on startup", async () => {
    const { host, captainId, r, release } = await startHeldFire();
    try {
      await host.reload(async () => {
        release();
        await vi.waitFor(() => expect(host.queued.get(captainId)).toHaveLength(1));
        // Let the send's completion handler finish before Captain starts again.
        await tick();
      });
    } finally {
      release();
    }
    expect(host.server.store.routineRuns(r.id)).toMatchObject([
      { at: host.now(), status: "queued" },
    ]);
    await host.reload();
    expect(host.server.store.routineRuns(r.id)).toHaveLength(1);
    expect(host.queued.get(captainId)).toHaveLength(1);
  });

  test("a disposed lookup cannot clear a replacement generation's send guard", async () => {
    const { host, captainId, fire, r } = await withRoutine({ threadDeadlineMs: 1_000 });
    host.busy.add(captainId);
    const [lookup, send] = [deferred(), deferred()];
    const before = host.sdkCalls("threads.get").length;
    host.threadHolds.get = lookup.promise;
    const oldFire = fire(r).catch((e: unknown) => e);
    try {
      await vi.waitFor(() => expect(host.sdkCalls("threads.get").length).toBeGreaterThan(before));
      host.threadHolds.get = null;
      await host.reload(async () => {});
      host.threadHolds.send = send.promise;
      const newFire = fire(r).catch((e: unknown) => e);
      await tick();
      lookup.resolve();
      const refusal = await oldFire;
      await host.reload();
      expect(await fire(r)).toMatchObject(IN_FLIGHT);
      expect(refusal).toBeInstanceOf(Refusal);
      expect(refusal).toMatchObject({ message: expect.stringMatching(/reloaded/u) });
      send.resolve();
      expect(await newFire).toMatchObject({ state: "queued" });
      expect(host.queued.get(captainId)).toHaveLength(1);
      expect(
        host.server.store
          .routineRuns(r.id)
          .map((x) => x.status)
          .sort(),
      ).toEqual(["queued", "skipped"]);
    } finally {
      lookup.resolve();
      send.resolve();
    }
  });

  test.each(["delete", "reschedule"] as const)(
    "settling a late send after %s cannot change the current routine's completion",
    async (mutation) => {
      const { host, captainId, routines, store, r, release } = await startHeldFire(false);
      const originalTime = host.now();
      const at = originalTime + 60_000;
      if (mutation === "delete") await run(routines.act(r, "delete"));
      else await run(routines.act(await run(routines.update(r, { schedule: { at } })), "pause"));
      host.setNow(at + 1_000);
      release();
      await vi.waitFor(() => expect(routineSends(host, captainId)).toHaveLength(1));
      if (mutation === "delete") {
        expect(store.routineRuns(r.id)).toEqual([]);
      } else {
        const cur = store.routine(r.id)!;
        expect((await run(routines.view(cur))).done).toBe(false);
        expect(cur).toMatchObject({ firedAt: null, deliveredAt: null });
        expect(store.routineRuns(r.id)[0]).toMatchObject({ at: host.now() });
      }
    },
  );

  test.each([
    ["a native archive", "archive"],
    ["a Captain's deletion", "delete"],
  ] as const)("a create queued behind %s is refused", async (_label, kind) => {
    const { host, captainId, routines, store, rows, create, gate, archive } = await routineHost();
    const open = gate(["automations_create"]);
    const first = create();
    await vi.waitFor(() => expect(host.automations.inFlight).toBe(1));
    const second = create({ name: "Digest" });
    const stop = kind === "archive" ? archive() : run(routines.removeCaptain(captainId));
    open();
    await first;
    await expect(second).rejects.toThrow(/no longer live/);
    await stop;
    if (kind === "archive") {
      await vi.waitFor(() => expect(allPaused(rows)).toBe(true));
      expect(rows.size).toBe(1);
    } else {
      expect([store.routinesOf(captainId), rows.size]).toEqual([[], 0]);
    }
  });

  test("a Captain lookup that times out is recorded, so a spent one-shot shows missed", async () => {
    const { host, routines, store, rows, create, fire } = await routineHost({
      threadDeadlineMs: 20,
    });
    const created = await create({ schedule: { at: host.now() + 60_000 } });
    host.setNow(host.now() + 120_000);
    const held = deferred();
    host.threadHolds.get = held.promise;
    await expect(fire(created)).rejects.toThrow(/did not answer/);
    host.threadHolds.get = null;
    held.resolve();
    // Automations disables a once automation after its run.
    const row = rows.get(created.automationId!);
    if (row) row.enabled = false;
    expect(store.routineRuns(created.id)[0]).toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/did not answer reading the Captain/),
    });
    const view = await run(routines.view(store.routine(created.id)!));
    expect(view.missed).toBe(true);
    expect(view.lastRun?.reason).toMatch(/did not answer/);
  });

  test("a stopped reconcile reads no further project", async () => {
    const { host, routines, store, gate } = await withRoutine();
    store.addCleanup(
      { kind: "delete", projectId: "proj_rampage", automationId: "auto_x", routineId: "r9" },
      "pending",
      1,
    );
    const open = gate(["automations_list"]);
    const stopping = new AbortController();
    const pass = run(routines.maintain(), stopping.signal);
    await vi.waitFor(() => expect(host.automations.inFlight).toBe(1));
    stopping.abort();
    open();
    await expect(pass).rejects.toBe(stopping.signal.reason);
    await settle();
    expect(autoCalls(host, "automations_list")).toHaveLength(1);
  });

  test.each([
    ["a slow maintenance item keeps its worker slot past the deadline", "slow"],
    ["a stopped maintenance pass starts no new work", "stopped"],
  ] as const)("%s", async (_label, mode) => {
    const { host, routines, rows, create, gate } = await routineHost(
      mode === "slow" ? { maintenanceDeadlineMs: 5 } : {},
    );
    for (let i = 0; i < 6; i++) await create({ name: `R${i}` });
    if (mode === "stopped") {
      const aborted = new AbortController();
      aborted.abort();
      const before = host.automations.calls.length;
      await expect(run(routines.maintain(), aborted.signal)).rejects.toThrow();
      expect(host.automations.calls.length).toBe(before);
    }
    rows.clear();
    const open = gate(["automations_create"]);
    const stopping = new AbortController();
    const pass = run(routines.maintain(), stopping.signal);
    await vi.waitFor(() => expect(host.automations.inFlight).toBe(4));
    if (mode === "slow") {
      await sleep(50);
      expect(host.automations.inFlight).toBe(4);
      open();
      await pass;
      expect(rows.size).toBe(6);
      return;
    }
    stopping.abort();
    await expect(pass).rejects.toBe(stopping.signal.reason);
    open();
    // The four under way still finish; a routine and its automation never part.
    await vi.waitFor(() => expect(rows.size).toBe(4));
    await settle();
    expect(rows.size).toBe(4);
  });
});

describe("default daily routines", () => {
  test("seedDefaults seeds all four defaults, skips existing names and removed defaults, and stops cleanly at the 20-routine cap", async () => {
    const host = await captainHost({ defaultTimezone: "America/Los_Angeles" });
    const { store, routines } = host.server;
    const owner = seedCaptain(host, "thr_existing", "Existing", undefined, [
      {
        bbProjectId: "proj_plugins",
        linearOrganizationId: null,
        linearTeamId: null,
        linearTeamKey: null,
      },
    ]);
    const custom = await run(
      routines.create(owner, {
        name: "backlog grooming",
        instruction: "My custom grooming routine.",
        schedule: { cron: "0 11 * * 1", timezone: "Europe/London" },
      }),
    );

    expect(await run(routines.seedDefaults(owner))).toEqual(DONE);
    const seeded = store.routinesOf("thr_existing");
    expect(seeded).toHaveLength(4);
    expect(seeded.find((r) => r.id === custom.id)?.instruction).toBe("My custom grooming routine.");
    expect(seeded.find((r) => r.name === "Drive sweep")?.schedule).toEqual({
      cron: "30 9 * * *",
      timezone: "America/Los_Angeles",
    });

    // Removing a default and rerunning seedDefaults keeps it removed.
    await run(routines.act(store.findRoutine("thr_existing", "Drive sweep")!, "delete"));
    expect(await run(routines.seedDefaults(owner))).toEqual(DONE);
    expect(store.findRoutine("thr_existing", "Drive sweep")).toBeNull();

    // At the 20-routine cap, remaining unseeded defaults warn and mark seeded.
    const fullOwner = seedCaptain(host, "thr_full", "Full");
    for (let i = 0; i < ROUTINES_PER_CAPTAIN; i += 1)
      await run(routines.create(fullOwner, { ...SWEEP, name: `Custom ${i}` }));
    const fullResult = await run(routines.seedDefaults(fullOwner));
    expect(fullResult.complete).toBe(true);
    expect(fullResult.warnings).toHaveLength(DEFAULT_ROUTINES.length);
    expect(store.routinesOf("thr_full")).toHaveLength(ROUTINES_PER_CAPTAIN);
  });

  test("maintain retries failed partial default seeding until complete and skips archived or deleted Captains", async () => {
    const host = await captainHost({ defaultTimezone: "UTC" });
    const { store, routines } = host.server;
    seedCaptain(host, "thr_partial", "Partial");
    // Deleted Captain (in store, absent in bb) and archived Captain.
    seedCaptain(host, "thr_gone", "Gone", false);
    seedCaptain(host, "thr_archived", "Archived", 1_000);

    let creates = 0;
    const origCall = host.automations.call;
    host.automations.call = async (method, input) => {
      if (method === "automations_create" && ++creates === 2)
        throw new Error("plugin automations is not running");
      return origCall(method, input);
    };

    expect((await run(routines.maintain())).pending).toBe(true);
    expect(store.defaultRoutineSeeded("thr_partial", "backlog-grooming")).toBe(true);
    expect(store.defaultRoutineSeeded("thr_partial", "drive-sweep")).toBe(false);
    expect(store.defaultRoutineSeeded("thr_gone", "backlog-grooming")).toBe(true);
    expect([store.routinesOf("thr_gone"), store.routinesOf("thr_archived")]).toEqual([[], []]);

    host.automations.call = origCall;
    expect(await run(routines.maintain())).toEqual({ pending: false });
    expect(store.routinesOf("thr_partial")).toHaveLength(4);
    expect(store.routinesOf("thr_archived")).toEqual([]);

    // Unarchiving lets the next maintenance pass seed it.
    await emitThread(host, "thread.unarchived", "thr_archived", null);
    expect(await run(routines.maintain())).toEqual({ pending: false });
    expect(store.routinesOf("thr_archived").map((r) => r.name)).toEqual(
      DEFAULT_ROUTINES.map((s) => s.name),
    );
  });
});

describe("default routine refresh", () => {
  const current = (host: CaptainHost, file: string) => host.server.files.read(`routines/${file}`);
  const refreshLogs = (host: CaptainHost) =>
    host.logs().filter((e) => JSON.stringify(e).includes("moved to the current"));

  /** A Captain with two unedited earlier defaults (grooming, cleanup) and two user-edited ones (sweep, rebase). */
  async function olderCaptain() {
    const { host, captainId } = await captainSession({ defaultTimezone: "UTC" });
    const { store, routines } = host.server;
    const set = (name: string, instruction: string, seeded = false) =>
      store.updateRoutine(
        store.findRoutine(captainId, name)!.id,
        seeded ? { instruction, seededHash: bodyHash(instruction) } : { instruction },
        host.now(),
      );
    return {
      host,
      captainId,
      store,
      routines,
      grooming: set("Backlog grooming", "Earlier shipped backlog grooming prompt.", true),
      cleanup: set("Stuck crew cleanup", "Earlier shipped stuck crew cleanup prompt.", true),
      sweep: set("Drive sweep", "User-edited drive sweep."),
      rebase: set("Rebase crew work", "User-edited rebase work."),
      backfill: () => host.server.routines.backfillDefaults(),
      cur: (file: string) => current(host, file),
    };
  }

  /** Exact released BBP-128 body of `routines/drive-sweep.md` (first entry in `released`). */
  const EARLIER_DRIVE_SWEEP = `In a background subagent, tidy this Captain's Drive and finished crew threads.

- Bring \`NOTES.md\` up to the current plan and drop what is done.
- Move briefs, findings, and attachments of \`done\` or \`canceled\` tasks into \`archive/\` in the Drive.
- Read anything new under \`crew/\` and act on or fold in what matters.
- Archive crew threads whose task is \`done\` or \`canceled\` and whose final report you have read, using \`bb thread archive <id>\`.
- Never edit \`CAPTAIN.md\`. If you spot a rule in \`CAPTAIN.md\` that contradicts another rule, report the contradiction in one line instead of changing the file.

Reply with one line summarizing what changed, or \`Drive clean\` if nothing changed.`;

  test("each default's file on disk matches its newest released hash", async () => {
    const host = await captainHost({ defaultTimezone: "UTC" });
    for (const spec of DEFAULT_ROUTINES) {
      const hash = bodyHash(host.server.files.read(spec.instructionFile));
      expect(
        spec.released.at(-1),
        `instructions/${spec.instructionFile}.md changed: append "${hash}" to \`released\` in default-routines.ts`,
      ).toBe(hash);
    }
  });

  test("routine lists project default provenance without separate source reads", async () => {
    const { host, captainId, rpc } = await captainSession();
    const { store, routines } = host.server;
    const seeded = store.routinesOf(captainId)[0]!;
    const edited = store.updateRoutine(seeded.id, { instruction: "My local edit" }, host.now());
    const custom = store.createRoutine({
      ...SWEEP,
      captainId,
      name: "Custom check",
      at: host.now(),
    });
    const listing = await rpc<{ routines: { id: string }[] }>("routines", { captainId });
    expect(listing.routines.find((r) => r.id === edited.id)).toMatchObject({
      source: "default",
      edited: true,
    });
    expect(listing.routines.find((r) => r.id === custom.id)).toMatchObject({
      source: "custom",
      edited: false,
    });
    const before = store.routinesOf(captainId);
    await rpc("routinePresets", {});
    expect(store.routinesOf(captainId)).toEqual(before);
    expect(await run(routines.view(edited))).toMatchObject({ source: "default", edited: true });
    expect(store.routinesOf(captainId).some((r) => r.source === "default" && !r.edited)).toBe(true);
  });
  test("a default whose file was edited in place is not a target", async () => {
    const { host, captainId } = await captainSession({ defaultTimezone: "UTC" });
    const { store } = host.server;
    const sweep = store.findRoutine(captainId, "Drive sweep")!;
    // Tracked Backlog grooming stays on its seeded body; sweep is untracked on an earlier released body.
    store.updateRoutine(sweep.id, { instruction: EARLIER_DRIVE_SWEEP }, host.now());
    store.setRoutineDefaultSeed(sweep.id, null, null);
    const editedInPlace = {
      read: (name: string) =>
        name === "routines/backlog-grooming" || name === "routines/drive-sweep"
          ? "Local in-place edit via Plugin prompts."
          : host.server.files.read(name),
    };
    expect(planDefaultRefresh(editedInPlace, store.routineSeedsOf(captainId))).toEqual({
      adopt: [],
      refresh: [],
    });
  });

  test("an untracked routine on a current released body is adopted with no Automation write; one on an earlier released body refreshes and gets tracked", async () => {
    const { host, captainId } = await captainSession({ defaultTimezone: "UTC" });
    const { store } = host.server;
    const find = (n: string) => store.findRoutine(captainId, n)!;
    const [grooming, sweep, rebase] = [
      find("Backlog grooming"),
      find("Drive sweep"),
      find("Rebase crew work"),
    ] as const;
    // Simulate pre-column DB rows: current released body, earlier released body, and custom edit.
    store.setRoutineDefaultSeed(grooming.id, null, null);
    store.updateRoutine(sweep.id, { instruction: EARLIER_DRIVE_SWEEP }, host.now());
    store.setRoutineDefaultSeed(sweep.id, null, null);
    store.updateRoutine(rebase.id, { instruction: "Custom rebase." }, host.now());
    const callsBefore = host.automations.calls.length;

    expect(await run(host.server.routines.backfillDefaults())).toEqual(DONE);
    // Only the stale earlier-released sweep touched Automations (1 get); grooming was adopted in SQLite only.
    expect(host.automations.calls.length).toBe(callsBefore + 1);
    const rows = store.routineSeedsOf(captainId);
    const rowOf = (id: string) => rows.find((r) => r.routine.id === id);
    expect(rowOf(grooming.id)).toMatchObject({
      defaultKey: "backlog-grooming",
      seededHash: bodyHash(current(host, "backlog-grooming")),
    });
    expect(rowOf(sweep.id)).toMatchObject({
      defaultKey: "drive-sweep",
      seededHash: bodyHash(current(host, "drive-sweep")),
      routine: { instruction: current(host, "drive-sweep") },
    });
    expect(store.routine(rebase.id)).toMatchObject({ source: "default", edited: true });
    expect(store.routine(grooming.id)).toMatchObject({ source: "default", edited: false });
    expect(rowOf(rebase.id)).toMatchObject({
      defaultKey: null,
      seededHash: null,
      routine: { instruction: "Custom rebase." },
    });

    // A one-byte edit of an earlier released body is left alone; trailing whitespace still refreshes.
    const untracked = (instruction: string) => [
      { routine: { ...sweep, instruction }, defaultKey: null, seededHash: null },
    ];
    expect(
      planDefaultRefresh(host.server.files, untracked(`${EARLIER_DRIVE_SWEEP}.`)).refresh,
    ).toEqual([]);
    expect(
      planDefaultRefresh(host.server.files, untracked(`${EARLIER_DRIVE_SWEEP}\n`)).refresh.map(
        (i) => i.routine.id,
      ),
    ).toEqual([sweep.id]);
  });

  test("a reload moves unedited earlier defaults to the current body, keeping id, name, schedule, pause and runs", async () => {
    const { host, captainId, grooming, sweep, rebase, cleanup, cur } = await olderCaptain();
    const fireGrooming = () => fireRoutine(host, grooming.id, grooming.automationId!);
    await run(host.server.routines.act(grooming, "pause"));
    await fireGrooming();
    const trigger = host.automations.rows.get(grooming.automationId!)?.trigger;
    const runsBefore = host.server.store.routineRuns(grooming.id);
    expect(runsBefore).toHaveLength(1);
    const sentBefore = host.sent.length;

    await host.reload();

    const { store } = host.server;
    expect(store.routine(grooming.id)).toMatchObject({
      id: grooming.id,
      name: "Backlog grooming",
      schedule: grooming.schedule,
      automationId: grooming.automationId,
      instruction: cur("backlog-grooming"),
    });
    expect(host.automations.rows.get(grooming.automationId!)).toMatchObject({
      enabled: false,
      trigger,
    });
    expect(store.routineRuns(grooming.id)).toEqual(runsBefore);
    expect(store.routine(cleanup.id)?.instruction).toBe(cur("stuck-crew-cleanup"));
    expect([store.routine(sweep.id), store.routine(rebase.id)]).toEqual([sweep, rebase]);
    expect([host.sent.length, refreshLogs(host).length]).toEqual([sentBefore, 2]);
    await fireGrooming();
    expect(routineSends(host, captainId).at(-1)?.text).toContain(cur("backlog-grooming"));
  });

  test("a renamed but unedited default is moved; a second pass changes nothing", async () => {
    const { host, store, routines, grooming, backfill, cur } = await olderCaptain();
    const renamed = await run(routines.update(grooming, { name: "Morning grooming" }));
    expect(await run(backfill())).toEqual(DONE);
    expect(store.routine(renamed.id)).toMatchObject({
      name: "Morning grooming",
      instruction: cur("backlog-grooming"),
    });
    const snap = () => [
      store.routinesOf(renamed.captainId),
      host.automations.calls.length,
      refreshLogs(host).length,
    ];
    const before = snap();
    expect(await run(backfill())).toEqual(DONE);
    expect(snap()).toEqual(before);
  });

  test("an edit landing between read and write wins, and the routine is left alone", async () => {
    const { host, store, routines, grooming, cleanup, backfill, cur } = await olderCaptain();
    const hold = deferred();
    host.threadHolds.get = hold.promise;
    const pass = run(backfill());
    await sleep(0);
    await run(routines.update(grooming, { instruction: "Groom only the todo column." }));
    host.threadHolds.get = null;
    hold.resolve();

    expect(await pass).toEqual({ complete: false, warnings: [] });
    expect(store.routine(grooming.id)?.instruction).toBe("Groom only the todo column.");
    expect(store.routine(cleanup.id)?.instruction).toBe(cur("stuck-crew-cleanup"));
    expect(await run(backfill())).toEqual(DONE);
    expect(store.routine(grooming.id)?.instruction).toBe("Groom only the todo column.");
  });

  test("a Captain archived in bb is left alone after a reload", async () => {
    const { host, captainId, grooming, backfill } = await olderCaptain();
    await emitThread(host, "thread.archived", captainId);
    await host.reload();
    expect(await run(backfill())).toEqual(DONE);
    expect([host.server.store.routine(grooming.id), refreshLogs(host)]).toEqual([grooming, []]);
  });

  test("a routine that fails twice stops holding maintenance at the 60 s retry, then recovers", async () => {
    const { host, store, grooming, backfill, cur } = await olderCaptain();
    host.automations.down = true;
    const first = await run(backfill());
    expect(first.complete).toBe(false);
    expect(first.warnings).toEqual([
      expect.stringContaining(`routine ${grooming.id} of Plugins not moved`),
      expect.stringContaining("not moved"),
    ]);
    const second = await run(backfill());
    expect(second.complete).toBe(true);
    expect(second.warnings).toHaveLength(2);
    expect(store.routine(grooming.id)).toEqual(grooming);
    host.automations.down = false;
    expect(await run(backfill())).toEqual(DONE);
    expect(store.routine(grooming.id)?.instruction).toBe(cur("backlog-grooming"));
  });
});

test("maintenance logs skipped scheduled fires without a catch-up burst", async () => {
  const { host, store, fire, r } = await withRoutine();
  setMaint(host, true);
  const skipped = { state: "skipped", run: { reason: "Captain maintenance" } };
  for (let n = 0; n < 3; n++) expect(await fire(r)).toMatchObject(skipped);
  setMaint(host, false);
  await runPass(host);
  expect(store.routineRuns(r.id).map((x) => x.status)).toEqual(Array(3).fill("skipped"));
  expect((await fire(r)).state).toBe("sent");
});

test.each([false, true])(
  "an archive while frozen pauses schedules after maintenance (first pause fails: %s)",
  async (failOnce) => {
    const { host, store, archive, rows, routines, r } = await withRoutine();
    setMaint(host, true);
    await archive();
    expect(rows.get(r.automationId!)?.enabled).toBe(true);
    setMaint(host, false);
    if (failOnce) {
      host.automations.failNext.add("automations_pause");
      expect((await run(routines.maintain())).pending).toBe(true);
      expect([rows.get(r.automationId!)?.enabled, store.routineEvents().length]).toEqual([true, 1]);
      host.setNow(host.now() + 60_000);
    }
    await run(routines.maintain());
    expect([rows.get(r.automationId!)?.enabled, store.routineEvents()]).toEqual([false, []]);
  },
);

test.each(["archived", "deleted"] as const)(
  "fire keeps the maintenance guard until %s Captain cleanup settles",
  async (kind) => {
    const { host, captainId, store, rows, create, fire, gate, r: first } = await withRoutine();
    await create({ name: "Second" });
    host.updateThread(captainId, kind === "archived" ? { archivedAt: 9000 } : { deletedAt: 9000 });
    const release = gate([kind === "archived" ? "automations_get" : "automations_delete"]);
    try {
      await expect(fire(first)).rejects.toThrow(kind);
      await vi.waitFor(() => expect(host.automations.inFlight).toBeGreaterThan(0));
      expect((await host.runCli(["maintenance", "on"])).stderr).toContain("in flight");
    } finally {
      release();
    }
    await vi.waitFor(() => expect(store.routineEvents()).toHaveLength(0));
    expect([rows.size, allPaused(rows)]).toEqual([kind === "archived" ? 2 : 0, true]);
    expectCliOk(await host.runCli(["maintenance", "on"]));
  },
);

test("pause retries back off across reloads and never re-read successfully paused schedules", async () => {
  const { host, create, archive, rows } = await withRoutine();
  await create({ name: "Second" });
  setMaint(host, true);
  await archive();
  setMaint(host, false);
  host.automations.calls.length = 0;
  host.automations.failNext.add("automations_pause");
  await run(host.server.routines.maintain());
  const failed = [...rows.values()].find((r) => r.enabled)!.id;
  expect(getReads(host)).toHaveLength(2);
  await host.reload();
  for (const minutes of [1, 2, 4, 8, 15, 15]) {
    host.automations.calls.length = 0;
    host.setNow(host.now() + minutes * 60_000 - 1);
    await run(host.server.routines.maintain());
    expect(getReads(host)).toEqual([]);
    host.setNow(host.now() + 1);
    host.automations.failNext.add("automations_pause");
    await run(host.server.routines.maintain());
    expect(getReads(host)).toEqual([failed]);
  }
  host.setNow(host.now() + 15 * 60_000);
  await run(host.server.routines.maintain());
  expect([rows.get(failed)?.enabled, host.server.store.routineEvents()]).toEqual([false, []]);
});

test.each([true, false])(
  "overlapping archived fires share a single pause pass (first pause fails: %s)",
  async (fail) => {
    const { host, captainId, store, create, fire, gate } = await routineHost();
    const [one, two] = [await create({ name: "One" }), await create({ name: "Two" })];
    host.updateThread(captainId, { archivedAt: 5000 });
    const { automations } = host;
    automations.calls.length = 0;
    const release = gate(["automations_get"]);
    if (fail) automations.failNext.add("automations_pause");
    try {
      await expect(fire(one)).rejects.toThrow("archived");
      await vi.waitFor(() => expect(automations.inFlight).toBe(1));
      // The gated read holds its routine lock. Either schedule can be first.
      const [held] = getReads(host);
      expect([one.automationId, two.automationId]).toContain(held);
      await expect(fire(held === one.automationId ? two : one)).rejects.toThrow("archived");
    } finally {
      release();
    }

    // The maintenance guard drains only after both detached cleanups settle.
    await vi.waitFor(async () => expectCliOk(await host.runCli(["maintenance", "on"])));
    expect(getReads(host).sort()).toEqual([one.automationId, two.automationId].sort());
    expect(autoCalls(host, "automations_pause")).toHaveLength(2);
    expect(store.routineEvents()).toHaveLength(fail ? 1 : 0);
    expect(store.duePauses(captainId, host.now())).toHaveLength(0);
    expect(store.duePauses(captainId, host.now() + 60_000)).toHaveLength(fail ? 1 : 0);
  },
);

test("Drive tokens resolve only in the wake and invalid neighbors prevent delivery", async () => {
  const { create, host, captainId, fire, store } = await routineHost();
  const instruction =
    'Read `drive:briefs/daily.md` and drive:second.md. Roots "drive:." "drive:./" Check drive:./.';
  const r = await create({ instruction });
  expect((await fire(r)).state).toBe("sent");
  const text = routineSends(host, captainId)[0]!.text;
  expect(text).toContain(host.storageRoot + "/" + captainId + "/briefs/daily.md");
  expect(text).toContain(host.storageRoot + "/" + captainId + "/second.md.");
  const root = host.storageRoot + "/" + captainId;
  expect(text).toContain(`Roots "${root}" "${root}" Check ${root}.`);
  expect(store.routine(r.id)?.instruction).toBe(instruction);
  for (const path of ["..", "../escape.md", "/absolute.md"]) {
    const bad = await create({ name: path, instruction: instruction + " drive:" + path });
    expect(await fire(bad)).toMatchObject({
      state: "skipped",
      run: { reason: expect.stringContaining("Drive") },
    });
  }
  expect(routineSends(host, captainId)).toHaveLength(1);
});

test("Drive previews distinguish a standalone root, punctuation and longer sibling IDs", () => {
  const root = "/storage/thr_1";
  expect(
    drivePreview(
      `cd "${root}" && cat "${root}/" Check ${root}. Read ${root}/abc.md and ${root}0/file`,
      [root],
    ),
  ).toBe(
    'cd "drive:." && cat "drive:." Check drive:./. Read drive:abc.md and /storage/thr_10/file',
  );
  expect(drivePreview(root + "0/file", [root])).toBeUndefined();
});
