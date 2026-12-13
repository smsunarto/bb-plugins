import { ROUTINES_PER_CAPTAIN, routinesTag } from "../contract/routines.ts";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, test, vi } from "vitest";
import { ROUTINE_ENV, ROUTINE_SCRIPT } from "./automations-client.ts";
import { bodyHash, DEFAULT_ROUTINES, planDefaultRefresh } from "./default-routines.ts";
import { Refusal } from "./output.ts";
import type { RoutineOwner } from "./routines.ts";
import {
  captainHost,
  captainSession,
  deferred,
  queuedRow,
  type CaptainHost,
  type FakeAutomation,
  type FakeOptions,
} from "../../test/test-host.ts";

const SWEEP = {
  name: "Stalled crew sweep",
  instruction: "Run bb captain status --all and nudge stalled crew.",
  schedule: { cron: "0 9 * * 1-5", timezone: "UTC" },
};
const DONE = { complete: true, warnings: [] };

type RoutineRef = { id: string; automationId: string | null };

async function archiveCaptain(host: CaptainHost, threadId: string, at = 5_000) {
  host.updateThread(threadId, { archivedAt: at });
  await host.harness.behavior.emitThreadEvent("thread.archived", {
    thread: makeThreadResponse({ id: threadId, archivedAt: at }),
  });
}

async function routineHost(options: FakeOptions = {}) {
  const { host, captainId } = await captainSession({ ...options, clearRoutines: true });
  const { threadId, name, homeProjectId } = host.server.store.captain(captainId)!;
  const owner: RoutineOwner = { threadId, name, homeProjectId };
  const { routines, store } = host.server;
  const { rows } = host.automations;
  const create = (
    patch: Omit<Partial<typeof SWEEP>, "schedule"> & {
      schedule?: typeof SWEEP.schedule | { at: number };
    } = {},
    opts?: { paused?: boolean },
  ) => routines.create(owner, { ...SWEEP, ...patch }, opts);
  const fire = (r: RoutineRef, runId: string | null = null) =>
    host.server.routines.fire(r.id, { automationId: r.automationId!, runId });
  const gate = (methods: string[]) => {
    const held = deferred();
    host.automations.gate = { until: held.promise, methods: new Set(methods) };
    return () => {
      host.automations.gate = null;
      held.resolve();
    };
  };
  const archive = (at = 5_000) => archiveCaptain(host, captainId, at);
  const creates = () =>
    host.automations.calls.filter((c) => c.method === "automations_create").length;
  return { host, captainId, owner, routines, store, rows, create, fire, gate, archive, creates };
}

function seedCaptain(
  host: CaptainHost,
  threadId: string,
  name: string,
  opts: {
    archivedAt?: number;
    addThread?: boolean;
    repos?: { bbProjectId: string; tasksProjectKey: string }[];
  } = {},
): RoutineOwner {
  if (opts.addThread !== false) {
    host.addThread({
      id: threadId,
      projectId: "proj_captains",
      title: name,
      ...(opts.archivedAt !== undefined ? { archivedAt: opts.archivedAt } : {}),
    });
  }
  const owner = { threadId, name, homeProjectId: "proj_captains" };
  host.server.store.putCaptain({ ...owner, createdAt: host.now(), repos: opts.repos ?? [] });
  return owner;
}

const routineSends = (host: CaptainHost, captainId: string) =>
  host.sent.filter((s) => s.threadId === captainId && s.text.startsWith("[captain] routine"));

const fakeAutomation = (
  id: string,
  projectId: string,
  name: string,
  script: string,
  routineId: string,
): FakeAutomation => ({
  id,
  projectId,
  name,
  enabled: true,
  trigger: { triggerType: "schedule", cron: "0 9 * * *", timezone: "UTC" },
  execution: { mode: "script", script, env: { [ROUTINE_ENV]: routineId } },
  runs: [],
});

async function startHeldFire(busy = true) {
  const ctx = await routineHost({ threadDeadlineMs: 20 });
  const created = await ctx.create();
  if (busy) ctx.host.busy.add(ctx.captainId);
  const held = deferred();
  ctx.host.threadHolds.send = held.promise;
  await expect(ctx.fire(created)).rejects.toThrow(/no answer yet/);
  return { ...ctx, created, held };
}

describe("create", () => {
  test("makes one script automation in the Captain's own project that calls fire", async () => {
    const { owner, rows, create } = await routineHost();
    // A Captain started since BBP-292 has its own project, not the shared "Captains" one.
    expect(owner.homeProjectId).toBe("proj_cap_plugins");
    const view = await create();

    const list = [...rows.values()];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      projectId: owner.homeProjectId,
      name: "Captain Plugins · Stalled crew sweep",
      enabled: true,
      trigger: { triggerType: "schedule", cron: "0 9 * * 1-5", timezone: "UTC" },
      execution: { mode: "script", script: ROUTINE_SCRIPT, env: { [ROUTINE_ENV]: view.id } },
    });
    expect(ROUTINE_SCRIPT).toContain('captain routine fire "$BB_CAPTAIN_ROUTINE_ID" --automation');
    expect(view).toMatchObject({
      id: "r1",
      automationId: list[0]?.id,
      when: "Every weekday at 9:00 AM",
      automation: { enabled: true },
    });
  });

  test("a one-shot schedules a once trigger; --paused creates it paused", async () => {
    const { host, rows, create } = await routineHost();
    const at = host.now() + 60_000;
    await create({ schedule: { at } }, { paused: true });
    expect([...rows.values()][0]).toMatchObject({
      enabled: false,
      trigger: { triggerType: "once", runAt: at },
    });
  });

  test("when Automations refuses or is down, nothing is stored", async () => {
    const { host, captainId, store, rows, create } = await routineHost();
    host.automations.refuseCreate = "cron is invalid";
    await expect(create()).rejects.toThrow(/cron is invalid/);
    host.automations.refuseCreate = null;
    host.automations.down = true;
    await expect(create()).rejects.toBeInstanceOf(Refusal);
    expect(store.routinesOf(captainId)).toEqual([]);
    expect(rows.size).toBe(0);
  });

  test("a past one-shot and a too-frequent cron are refused before Automations", async () => {
    const { host, create } = await routineHost();
    await expect(create({ schedule: { at: host.now() - 1 } })).rejects.toThrow(/passed/);
    await expect(create({ schedule: { cron: "*/5 * * * *", timezone: "UTC" } })).rejects.toThrow(
      /every 15 minutes/,
    );
    expect(host.automations.calls).toEqual([]);
  });
});

describe("update and actions", () => {
  test("a new schedule updates the one automation in place", async () => {
    const { routines, rows, create } = await routineHost();
    const created = await create();
    const updated = await routines.update(created, {
      name: "Sweep",
      schedule: { cron: "0 10 * * 1", timezone: "Europe/Berlin" },
    });
    expect(rows.size).toBe(1);
    expect(rows.get(created.automationId!)).toMatchObject({
      name: "Captain Plugins · Sweep",
      trigger: { cron: "0 10 * * 1", timezone: "Europe/Berlin" },
    });
    expect(updated).toMatchObject({ name: "Sweep", when: "Every Monday at 10:00 AM" });
  });

  test("an automation deleted outside Captain is made again, never doubled", async () => {
    const { routines, rows, create } = await routineHost();
    const created = await create();
    rows.clear();
    const updated = await routines.update(created, { instruction: "New words" });
    expect(rows.size).toBe(1);
    expect(updated.automationId).not.toBe(created.automationId);
    expect(updated.instruction).toBe("New words");
  });

  test("a spent one-shot keeps its name editable, and a new time arms it again", async () => {
    const { host, routines, store, rows, create, fire } = await routineHost();
    const created = await create({ schedule: { at: host.now() + 60_000 } });
    const row = rows.get(created.automationId!);
    // The run came and went: Automations disables a once automation after it.
    host.setNow(host.now() + 120_000);
    await fire(created);
    if (row !== undefined) row.enabled = false;
    expect((await routines.view(store.routine(created.id) as never)).done).toBe(true);

    const renamed = await routines.update(created, { name: "Renamed" });
    expect(renamed.name).toBe("Renamed");
    expect(row?.enabled).toBe(false);

    const at = host.now() + 60_000;
    const rearmed = await routines.update(renamed, { schedule: { at } });
    expect(row).toMatchObject({ enabled: true, trigger: { triggerType: "once", runAt: at } });
    expect(rearmed.automation?.enabled).toBe(true);
    expect(rearmed.done).toBe(false);
    expect(rows.size).toBe(1);
    // The rename sent only the name: the spent trigger would have been refused.
    const rename = host.automations.calls.find((call) => call.method === "automations_update");
    expect(rename?.input).not.toHaveProperty("trigger");
  });

  test("moving a paused one-shot's time keeps it paused (finding 4)", async () => {
    const { host, routines, rows, create } = await routineHost();
    const created = await create({ schedule: { at: host.now() + 60_000 } }, { paused: true });
    const moved = await routines.update(created, { schedule: { at: host.now() + 120_000 } });
    expect(moved.automation?.enabled).toBe(false);
    expect(rows.get(created.automationId!)?.enabled).toBe(false);
  });

  test("an update queued behind a delete is refused and makes nothing (finding 10)", async () => {
    const { routines, rows, create } = await routineHost();
    const created = await create();
    const removing = routines.act(created, "delete");
    const updating = routines.update(created, {
      schedule: { cron: "0 10 * * *", timezone: "UTC" },
    });
    await removing;
    await expect(updating).rejects.toThrow(/was removed/);
    expect(rows.size).toBe(0);
  });

  test("two renames to one name: the loser's schedule is untouched (finding 11)", async () => {
    const { routines, store, rows, create } = await routineHost();
    const a = await create();
    const b = await create({ name: "Digest" });
    const next = { cron: "0 11 * * *", timezone: "UTC" };
    const results = await Promise.allSettled([
      routines.update(a, { name: "Same", schedule: next }),
      routines.update(b, { name: "Same", schedule: next }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const loser = results[0]?.status === "rejected" ? a : b;
    expect(store.routine(loser.id)?.schedule).toEqual(SWEEP.schedule);
    expect(rows.get(loser.automationId!)?.trigger).toMatchObject({ cron: "0 9 * * 1-5" });
  });

  test("pause, resume and delete pass through", async () => {
    const { routines, store, rows, create } = await routineHost();
    const created = await create();
    expect((await routines.act(created, "pause")).view?.automation?.enabled).toBe(false);
    expect(rows.get(created.automationId!)?.enabled).toBe(false);
    expect((await routines.act(created, "resume")).view?.automation?.enabled).toBe(true);
    await routines.act(created, "delete");
    expect(rows.size).toBe(0);
    expect(store.routine(created.id)).toBeNull();
  });

  test("archiving a Captain pauses its automations; deleting it removes them", async () => {
    const { host, captainId, store, rows, create, archive } = await routineHost();
    const one = await create();
    const two = await create({ name: "Digest" });
    await archive();
    await waitFor(() => [one, two].every((r) => rows.get(r.automationId!)?.enabled === false));
    await host.harness.behavior.emitThreadEvent("thread.deleted", {
      thread: makeThreadResponse({ id: captainId, archivedAt: 5_000 }),
    });
    await waitFor(() => rows.size === 0);
    expect(store.routinesOf(captainId)).toEqual([]);
  });
});

describe("fire", () => {
  test("sends the rendered routine with queue-if-active and records the run", async () => {
    const { host, captainId, store, create, fire } = await routineHost();
    const created = await create();
    expect((await fire(created, "arun_x")).state).toBe("sent");
    const [send] = routineSends(host, captainId);
    expect(send?.mode).toBe("queue-if-active");
    expect(send?.text.split("\n")[0]).toBe('[captain] routine r1 "Stalled crew sweep" · scheduled');
    for (const phrase of [
      SWEEP.instruction,
      "the user did not type it",
      "end the turn with no text",
      "all-clear line such as `Drive clean`",
      "On a `· test` run:",
    ]) {
      expect(send?.text).toContain(phrase);
    }
    expect(store.routineRuns(created.id)).toMatchObject([
      { trigger: "schedule", status: "sent", reason: null },
    ]);
  });

  test("refuses an automation that no longer schedules the routine", async () => {
    const { host, captainId, routines, store, create } = await routineHost();
    const created = await create();
    await expect(
      routines.fire(created.id, { automationId: "auto_old", runId: null }),
    ).rejects.toThrow(/no longer schedules r1/);
    await expect(routines.fire(created.id, { automationId: "", runId: null })).rejects.toThrow(
      Refusal,
    );
    expect(routineSends(host, captainId)).toEqual([]);
    expect(store.routineRuns(created.id)).toEqual([]);
  });

  test("refuses an archived Captain and pauses its routines", async () => {
    const { host, captainId, store, rows, create, fire } = await routineHost();
    const one = await create();
    const two = await create({ name: "Digest" });
    host.updateThread(captainId, { archivedAt: 9_000 });
    await expect(fire(one)).rejects.toThrow(/archived/);
    await waitFor(() => [one, two].every((r) => rows.get(r.automationId!)?.enabled === false));
    expect(routineSends(host, captainId)).toEqual([]);
    expect(store.routineRuns(one.id)).toMatchObject([
      { status: "failed", reason: "Captain archived" },
    ]);
  });

  test("three fires against a busy Captain send two messages and record one skip", async () => {
    const { host, captainId, store, create, fire } = await routineHost();
    const created = await create();
    host.busy.add(captainId);

    expect((await fire(created)).state).toBe("queued");
    // The running turn ends; the queued run starts the next one, and the Captain is busy again.
    host.drainQueue(captainId);
    expect((await fire(created)).state).toBe("queued");
    // That run is still waiting behind the turn: this one is skipped.
    expect((await fire(created)).state).toBe("skipped");

    expect(routineSends(host, captainId)).toHaveLength(2);
    const runs = store.routineRuns(created.id);
    expect(runs.map((run) => run.status)).toEqual(["skipped", "queued", "queued"]);
    expect(runs[0]?.reason).toBe("previous run still queued");
  });

  test("another routine's queued message, or a failed row, does not skip this one", async () => {
    const { host, captainId, create, fire } = await routineHost();
    const created = await create();
    host.queued.set(captainId, [
      queuedRow("qm_1", '[captain] routine r10 "Other" · scheduled', { kind: "turn" }),
      {
        ...queuedRow("qm_2", '[captain] routine r1 "Stalled crew sweep" · scheduled', {
          kind: "turn",
        }),
        state: "failed_exhausted",
      },
    ]);
    expect((await fire(created)).state).toBe("sent");
  });

  test("a Test run started through Captain records trigger test", async () => {
    const { host, captainId, routines, store, create } = await routineHost();
    const created = await create();
    host.automations.onRun = async (row, runId) => {
      await routines.fire(row.execution.env?.[ROUTINE_ENV] as string, {
        automationId: row.id,
        runId,
      });
    };
    const { runId } = await routines.act(created, "run");
    expect(runId).toMatch(/^arun_/);
    await waitFor(() => routineSends(host, captainId).length === 1);
    expect(routineSends(host, captainId)[0]?.text.split("\n")[0]).toContain("· test");
    expect(store.routineRuns(created.id)).toMatchObject([{ trigger: "test" }]);
  });
});

describe("reconcile", () => {
  test("reschedules a routine whose automation is gone and deletes an orphan", async () => {
    const { host, owner, routines, store, rows, create } = await routineHost();
    const kept = await create();
    const lost = await create({ name: "Digest" });
    const past = await create({ name: "Once", schedule: { at: host.now() + 1_000 } });
    rows.delete(lost.automationId!);
    rows.delete(past.automationId!);
    rows.set(
      "auto_orphan",
      fakeAutomation(
        "auto_orphan",
        owner.homeProjectId,
        "Captain Plugins · gone",
        ROUTINE_SCRIPT,
        "r99",
      ),
    );
    // Copied config with the same env key but its own script: not Captain's to delete.
    rows.set(
      "auto_foreign",
      fakeAutomation("auto_foreign", owner.homeProjectId, "Someone else", "echo hi", "r98"),
    );
    host.setNow(host.now() + 5_000);

    expect(await routines.reconcile()).toBe(true);

    expect(rows.has("auto_orphan")).toBe(false);
    expect(rows.has("auto_foreign")).toBe(true);
    expect(rows.has(kept.automationId!)).toBe(true);
    const relost = store.routine(lost.id);
    expect(relost?.automationId).not.toBe(lost.automationId);
    expect(rows.has(relost?.automationId as string)).toBe(true);
    // The one-shot's time passed while its automation was gone: it is not made again.
    expect(store.routine(past.id)?.automationId).toBeNull();
    expect(rows.size).toBe(3);
  });

  test("retries until Automations answers, then runs once", async () => {
    const { host, routines, create } = await routineHost();
    await create();
    host.automations.down = true;
    expect(await routines.reconcile()).toBe(false);
    host.automations.down = false;
    expect(await routines.reconcile()).toBe(true);
    const calls = host.automations.calls.length;
    expect(await routines.reconcile()).toBe(true);
    expect(host.automations.calls.length).toBe(calls);
  });
});

describe("durability", () => {
  test("an unreadable queue skips the run and sends nothing (finding 3)", async () => {
    const { host, captainId, create, fire } = await routineHost();
    const created = await create();
    host.harness.sdk.stub("threads.queuedMessages.list", async () => {
      throw new Error("queue read timed out");
    });
    expect(await fire(created)).toMatchObject({
      state: "skipped",
      run: { reason: "queue unreadable" },
    });
    expect(routineSends(host, captainId)).toEqual([]);
  });

  test("a test run stays a test run across a reload (finding 13)", async () => {
    const { host, captainId, routines, create, fire } = await routineHost();
    const created = await create();
    const { runId } = await routines.act(created, "run");
    await host.reload();
    await fire(created, runId);
    expect(routineSends(host, captainId)[0]?.text.split("\n")[0]).toContain("· test");
    expect(host.server.store.routineRuns(created.id)).toMatchObject([{ trigger: "test" }]);
    expect(host.server.store.routine(created.id)?.deliveredAt).toBeNull();
  });

  test("a failed repair stays pending and is retried (finding 8)", async () => {
    const { host, routines, store, rows, create } = await routineHost();
    const created = await create();
    rows.delete(created.automationId!);
    host.automations.refuseCreate = "Automations busy";
    expect((await routines.maintain()).pending).toBe(true);
    expect(store.cleanups()).toMatchObject([{ kind: "repair", routineId: created.id }]);
    expect(rows.size).toBe(0);

    host.automations.refuseCreate = null;
    expect((await routines.maintain()).pending).toBe(false);
    expect(store.cleanups()).toEqual([]);
    expect(rows.size).toBe(1);
  });

  test("a failed delete of a deleted Captain's automation is retried (finding 9)", async () => {
    const { host, captainId, routines, store, rows, create } = await routineHost();
    const created = await create();
    host.automations.down = true;
    await routines.removeCaptain(captainId);
    expect(store.routinesOf(captainId)).toEqual([]);
    expect(store.cleanups()).toMatchObject([
      { kind: "delete", automationId: created.automationId },
    ]);
    host.automations.down = false;
    await routines.maintain();
    expect(rows.size).toBe(0);
    expect(store.cleanups()).toEqual([]);
  });

  test("the crew check makes no Automations calls (finding 15)", async () => {
    const { host, create } = await routineHost();
    await create();
    const before = host.automations.calls.length;
    await host.server.check.pass();
    expect(host.automations.calls.length).toBe(before);
  });
});

describe("deletes, names and maintenance limits", () => {
  test.each([
    ["while Automations is down retires the routine and keeps the delete", true],
    ["retires the routine locally before Automations answers", false],
  ] as const)("a delete %s", async (_label, down) => {
    const { host, routines, store, rows, create, creates, gate } = await routineHost();
    const created = await create();
    let pendingDelete: Promise<unknown> = Promise.resolve();
    let open: (() => void) | null = null;
    if (down) {
      host.automations.down = true;
      await routines.act(created, "delete");
    } else {
      open = gate(["automations_delete"]);
      pendingDelete = routines.act(created, "delete");
      await waitFor(() => host.automations.inFlight === 1);
    }
    // An interruption here leaves no routine to remake, only the delete to retry.
    expect(store.routine(created.id)).toBeNull();
    expect(store.cleanups()).toMatchObject([
      { kind: "delete", automationId: created.automationId, routineId: created.id },
    ]);
    const before = creates();
    if (down) {
      host.automations.down = false;
      await routines.maintain();
    } else {
      open!();
      await pendingDelete;
    }
    expect(rows.size).toBe(0);
    expect(store.cleanups()).toEqual([]);
    expect(creates()).toBe(before);
  });

  test("a pending delete of a routine's automation stops repair from remaking it", async () => {
    const { owner, routines, store, rows, create, creates } = await routineHost();
    const created = await create();
    const automationId = created.automationId!;
    store.addCleanup(
      { kind: "delete", projectId: owner.homeProjectId, automationId, routineId: created.id },
      "pending",
      1,
    );
    rows.delete(automationId);
    const before = creates();
    await routines.maintain();
    expect(creates()).toBe(before);
  });

  test("a delete retry keeps an automation whose script changed since", async () => {
    const { host, routines, store, rows, create } = await routineHost();
    const created = await create();
    const row = rows.get(created.automationId!);
    if (row === undefined) throw new Error("no automation");
    host.automations.down = true;
    await routines.act(created, "delete");
    host.automations.down = false;
    row.execution = { ...row.execution, script: "echo someone else's job\n" };
    await routines.maintain();
    expect(rows.has(row.id)).toBe(true);
    expect(store.cleanups()).toEqual([]);
  });

  test.each([
    ["never refuses a create of the same name", "Digest", true],
    ["of a name being renamed away waits, so a failed rename restores it", SWEEP.name, false],
  ] as const)("a rename that fails %s", async (_label, createName, succeeds) => {
    const { host, routines, store, rows, create, gate } = await routineHost();
    const first = await create();
    const open = gate(["automations_update"]);
    const renaming = routines.update(first, { name: "Digest" });
    await waitFor(() => host.automations.inFlight === 1);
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
    const { host, captainId, store, created, fire, held } = await startHeldFire();
    // The queue is still empty: only the guard stops a second message.
    host.setNow(host.now() + 1_000);
    expect((await fire(created)).state).toBe("skipped");
    host.threadHolds.send = null;
    held.resolve();
    await waitFor(() => store.routineRuns(created.id).length === 2);
    expect(routineSends(host, captainId)).toHaveLength(1);
    expect(host.queued.get(captainId)).toHaveLength(1);
    expect(store.routineRuns(created.id).map((run) => [run.status, run.reason])).toEqual([
      ["skipped", "previous delivery in flight"],
      ["queued", null],
    ]);
    expect(store.routineRuns(created.id, 1)[0]?.at).toBe(host.now());
  });

  test("a reload preserves an outstanding send and records it on the current plugin", async () => {
    const { host, captainId, created, fire, held } = await startHeldFire();
    try {
      await host.reload();
      await expect(fire(created)).resolves.toMatchObject({
        state: "skipped",
        run: { reason: "previous delivery in flight" },
      });
    } finally {
      held.resolve();
    }
    await waitFor(() => host.server.store.routineRuns(created.id).length === 2);
    expect(host.queued.get(captainId)).toHaveLength(1);
  });

  test("a send that settles between plugin generations is recorded once on startup", async () => {
    const { host, captainId, created, held } = await startHeldFire();
    try {
      await host.reload(async () => {
        held.resolve();
        await waitFor(() => host.queued.get(captainId)?.length === 1);
        // Let the send's completion handler finish before Captain starts again.
        await new Promise<void>((resolve) => setImmediate(resolve));
      });
    } finally {
      held.resolve();
    }
    expect(host.server.store.routineRuns(created.id)).toMatchObject([
      { at: host.now(), status: "queued" },
    ]);
    await host.reload();
    expect(host.server.store.routineRuns(created.id)).toHaveLength(1);
    expect(host.queued.get(captainId)).toHaveLength(1);
  });

  test("a disposed lookup cannot clear a replacement generation's send guard", async () => {
    const { host, captainId, routines, create, fire } = await routineHost({
      threadDeadlineMs: 1_000,
    });
    const created = await create();
    const call = { automationId: created.automationId!, runId: null };
    host.busy.add(captainId);
    const lookup = deferred();
    const send = deferred();
    const before = host.harness.inspection.sdk.callsTo("threads.get").length;
    host.threadHolds.get = lookup.promise;
    const oldFire = routines.fire(created.id, call).catch((error: unknown) => error);
    try {
      await waitFor(() => host.harness.inspection.sdk.callsTo("threads.get").length > before);
      host.threadHolds.get = null;
      await host.reload(async () => {});
      host.threadHolds.send = send.promise;
      const newFire = fire(created).catch((error: unknown) => error);
      await new Promise<void>((resolve) => setImmediate(resolve));
      lookup.resolve();
      const refusal = await oldFire;
      await host.reload();
      expect(await fire(created)).toMatchObject({
        state: "skipped",
        run: { reason: "previous delivery in flight" },
      });
      expect(refusal).toBeInstanceOf(Refusal);
      expect(refusal).toMatchObject({ message: expect.stringMatching(/reloaded/u) });
      send.resolve();
      expect(await newFire).toMatchObject({ state: "queued" });
      expect(host.queued.get(captainId)).toHaveLength(1);
      expect(
        host.server.store
          .routineRuns(created.id)
          .map((run) => run.status)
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
      const { host, captainId, routines, store, created, held } = await startHeldFire(false);
      const originalTime = host.now();
      const at = originalTime + 60_000;
      if (mutation === "delete") await routines.act(created, "delete");
      else {
        const updated = await routines.update(created, { schedule: { at } });
        await routines.act(updated, "pause");
      }
      host.setNow(at + 1_000);
      held.resolve();
      await waitFor(() => routineSends(host, captainId).length === 1);
      if (mutation === "delete") {
        expect(store.routineRuns(created.id)).toEqual([]);
      } else {
        const current = store.routine(created.id)!;
        expect((await routines.view(current)).done).toBe(false);
        expect(current).toMatchObject({ firedAt: null, deliveredAt: null });
        expect(store.routineRuns(created.id)[0]).toMatchObject({ at: originalTime });
      }
    },
  );

  test("a completed wake invalidates the routines tag once", async () => {
    const { host, captainId, create, fire } = await routineHost();
    const created = await create();
    const invalidations = host.harness.inspection.experimental_rpcInvalidations;
    const before = invalidations.length;
    await fire(created);
    expect(
      invalidations
        .slice(before)
        .flat()
        .filter((tag) => tag === routinesTag(captainId)),
    ).toHaveLength(1);
  });

  test.each([
    ["a native archive", "archive"],
    ["a Captain's deletion", "delete"],
  ] as const)("a create queued behind %s is refused", async (_label, kind) => {
    const { host, captainId, routines, store, rows, create, gate, archive } = await routineHost();
    const open = gate(["automations_create"]);
    const first = create();
    await waitFor(() => host.automations.inFlight === 1);
    const second = create({ name: "Digest" });
    const stop = kind === "archive" ? archive() : routines.removeCaptain(captainId);
    open();
    await first;
    await expect(second).rejects.toThrow(/no longer live/);
    await stop;
    if (kind === "archive") {
      await waitFor(() => [...rows.values()].every((row) => !row.enabled));
      expect(rows.size).toBe(1);
    } else {
      expect(store.routinesOf(captainId)).toEqual([]);
      expect(rows.size).toBe(0);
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
    if (row !== undefined) row.enabled = false;
    expect(store.routineRuns(created.id)[0]).toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/did not answer reading the Captain/),
    });
    const view = await routines.view(store.routine(created.id) as never);
    expect(view.missed).toBe(true);
    expect(view.lastRun?.reason).toMatch(/did not answer/);
  });

  test("a stopped reconcile reads no further project", async () => {
    const { host, routines, store, create, gate } = await routineHost();
    await create();
    store.addCleanup(
      { kind: "delete", projectId: "proj_rampage", automationId: "auto_x", routineId: "r9" },
      "pending",
      1,
    );
    const open = gate(["automations_list"]);
    const stopping = new AbortController();
    const pass = routines.maintain(stopping.signal);
    await waitFor(() => host.automations.inFlight === 1);
    stopping.abort();
    open();
    await pass;
    expect(host.automations.calls.filter((c) => c.method === "automations_list")).toHaveLength(1);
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
      await routines.maintain(aborted.signal);
      expect(host.automations.calls.length).toBe(before);
    }
    rows.clear();
    const open = gate(["automations_create"]);
    const stopping = new AbortController();
    const pass = routines.maintain(mode === "stopped" ? stopping.signal : undefined);
    await waitFor(() => host.automations.inFlight === 4);
    if (mode === "slow") {
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(host.automations.inFlight).toBe(4);
    } else {
      stopping.abort();
    }
    open();
    const result = await pass;
    if (mode === "slow") expect(rows.size).toBe(6);
    else {
      expect(result.pending).toBe(true);
      expect(rows.size).toBe(4);
    }
  });
});

describe("default daily routines", () => {
  test("seedDefaults seeds all four defaults, skips existing names and removed defaults, and stops cleanly at the 20-routine cap", async () => {
    const host = await captainHost({ defaultTimezone: "America/Los_Angeles" });
    const { store, routines } = host.server;
    const owner = seedCaptain(host, "thr_existing", "Existing", {
      repos: [{ bbProjectId: "proj_plugins", tasksProjectKey: "BBPLUGINS" }],
    });
    const custom = await routines.create(owner, {
      name: "backlog grooming",
      instruction: "My custom grooming routine.",
      schedule: { cron: "0 11 * * 1", timezone: "Europe/London" },
    });

    expect(await routines.seedDefaults(owner)).toEqual(DONE);
    const seeded = store.routinesOf("thr_existing");
    expect(seeded).toHaveLength(4);
    expect(seeded.find((r) => r.id === custom.id)?.instruction).toBe("My custom grooming routine.");
    expect(seeded.find((r) => r.name === "Drive sweep")?.schedule).toEqual({
      cron: "30 9 * * *",
      timezone: "America/Los_Angeles",
    });

    // Removing a default and rerunning seedDefaults keeps it removed.
    await routines.act(store.findRoutine("thr_existing", "Drive sweep")!, "delete");
    expect(await routines.seedDefaults(owner)).toEqual(DONE);
    expect(store.findRoutine("thr_existing", "Drive sweep")).toBeNull();

    // At the 20-routine cap, remaining unseeded defaults warn and mark seeded.
    const fullOwner = seedCaptain(host, "thr_full", "Full");
    for (let i = 0; i < ROUTINES_PER_CAPTAIN; i += 1) {
      await routines.create(fullOwner, { ...SWEEP, name: `Custom ${i}` });
    }
    const fullResult = await routines.seedDefaults(fullOwner);
    expect(fullResult.complete).toBe(true);
    expect(fullResult.warnings).toHaveLength(DEFAULT_ROUTINES.length);
    expect(store.routinesOf("thr_full")).toHaveLength(ROUTINES_PER_CAPTAIN);
  });

  test("maintain retries failed partial default seeding until complete and skips archived or deleted Captains", async () => {
    const host = await captainHost({ defaultTimezone: "UTC" });
    const { store, routines } = host.server;
    seedCaptain(host, "thr_partial", "Partial");
    // Deleted Captain (in store, absent in bb) and archived Captain.
    seedCaptain(host, "thr_gone", "Gone", { addThread: false });
    seedCaptain(host, "thr_archived", "Archived", { archivedAt: 1_000 });

    let creates = 0;
    const origCall = host.automations.call;
    host.automations.call = async (method, input) => {
      if (method === "automations_create" && ++creates === 2) {
        throw new Error("plugin automations is not running");
      }
      return origCall(method, input);
    };

    expect((await routines.maintain()).pending).toBe(true);
    expect(store.defaultRoutineSeeded("thr_partial", "backlog-grooming")).toBe(true);
    expect(store.defaultRoutineSeeded("thr_partial", "drive-sweep")).toBe(false);
    expect(store.routinesOf("thr_gone")).toEqual([]);
    expect(store.defaultRoutineSeeded("thr_gone", "backlog-grooming")).toBe(true);
    expect(store.routinesOf("thr_archived")).toEqual([]);

    host.automations.call = origCall;
    expect(await routines.maintain()).toEqual({ pending: false });
    expect(store.routinesOf("thr_partial")).toHaveLength(4);
    expect(store.routinesOf("thr_archived")).toEqual([]);

    // Unarchiving lets the next maintenance pass seed it.
    host.updateThread("thr_archived", { archivedAt: null });
    await host.harness.behavior.emitThreadEvent("thread.unarchived", {
      thread: makeThreadResponse({ id: "thr_archived", archivedAt: null }),
    });
    expect(await routines.maintain()).toEqual({ pending: false });
    expect(store.routinesOf("thr_archived").map((r) => r.name)).toEqual(
      DEFAULT_ROUTINES.map((spec) => spec.name),
    );
  });
});

describe("default routine refresh", () => {
  const OLD_GROOMING = "Earlier shipped backlog grooming prompt.";
  const OLD_CLEANUP = "Earlier shipped stuck crew cleanup prompt.";
  const current = (host: CaptainHost, file: string) => host.server.files.read(`routines/${file}`);
  const refreshLogs = (host: CaptainHost) =>
    host.logs().filter((entry) => JSON.stringify(entry).includes("moved to the current"));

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
    const grooming = set("Backlog grooming", OLD_GROOMING, true);
    const cleanup = set("Stuck crew cleanup", OLD_CLEANUP, true);
    const sweep = set("Drive sweep", "User-edited drive sweep.");
    const rebase = set("Rebase crew work", "User-edited rebase work.");
    const backfill = () => host.server.routines.backfillDefaults();
    return { host, captainId, store, routines, grooming, sweep, rebase, cleanup, backfill };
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
    const grooming = store.findRoutine(captainId, "Backlog grooming")!;
    const sweep = store.findRoutine(captainId, "Drive sweep")!;
    const rebase = store.findRoutine(captainId, "Rebase crew work")!;
    // Simulate pre-column DB rows: current released body, earlier released body, and custom edit.
    store.setRoutineDefaultSeed(grooming.id, null, null);
    store.updateRoutine(sweep.id, { instruction: EARLIER_DRIVE_SWEEP }, host.now());
    store.setRoutineDefaultSeed(sweep.id, null, null);
    store.updateRoutine(rebase.id, { instruction: "Custom rebase." }, host.now());
    const callsBefore = host.automations.calls.length;

    expect(await host.server.routines.backfillDefaults()).toEqual(DONE);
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
      routine: expect.objectContaining({ instruction: current(host, "drive-sweep") }),
    });
    expect(rowOf(rebase.id)).toMatchObject({
      defaultKey: null,
      seededHash: null,
      routine: expect.objectContaining({ instruction: "Custom rebase." }),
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
        (item) => item.routine.id,
      ),
    ).toEqual([sweep.id]);
  });

  test("a reload moves unedited earlier defaults to the current body, keeping id, name, schedule, pause and runs", async () => {
    const { host, captainId, grooming, sweep, rebase, cleanup } = await olderCaptain();
    const fireGrooming = () =>
      host.server.routines.fire(grooming.id, { automationId: grooming.automationId!, runId: null });
    await host.server.routines.act(grooming, "pause");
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
      instruction: current(host, "backlog-grooming"),
    });
    expect(host.automations.rows.get(grooming.automationId!)).toMatchObject({
      enabled: false,
      trigger,
    });
    expect(store.routineRuns(grooming.id)).toEqual(runsBefore);
    expect(store.routine(cleanup.id)?.instruction).toBe(current(host, "stuck-crew-cleanup"));
    expect(store.routine(sweep.id)).toEqual(sweep);
    expect(store.routine(rebase.id)).toEqual(rebase);
    expect(host.sent.length).toBe(sentBefore);
    expect(refreshLogs(host)).toHaveLength(2);

    await fireGrooming();
    expect(routineSends(host, captainId).at(-1)?.text).toContain(current(host, "backlog-grooming"));
  });

  test("a renamed but unedited default is moved; a second pass changes nothing", async () => {
    const { host, store, routines, grooming, backfill } = await olderCaptain();
    const renamed = await routines.update(grooming, { name: "Morning grooming" });

    expect(await backfill()).toEqual(DONE);
    expect(store.routine(renamed.id)).toMatchObject({
      name: "Morning grooming",
      instruction: current(host, "backlog-grooming"),
    });

    const snapshot = store.routinesOf(renamed.captainId);
    const calls = host.automations.calls.length;
    const logs = refreshLogs(host).length;
    expect(await backfill()).toEqual(DONE);
    expect(store.routinesOf(renamed.captainId)).toEqual(snapshot);
    expect(host.automations.calls.length).toBe(calls);
    expect(refreshLogs(host)).toHaveLength(logs);
  });

  test("an edit landing between read and write wins, and the routine is left alone", async () => {
    const { host, store, routines, grooming, cleanup, backfill } = await olderCaptain();
    const hold = deferred();
    host.threadHolds.get = hold.promise;
    const pass = backfill();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await routines.update(grooming, { instruction: "Groom only the todo column." });
    host.threadHolds.get = null;
    hold.resolve();

    expect(await pass).toEqual({ complete: false, warnings: [] });
    expect(store.routine(grooming.id)?.instruction).toBe("Groom only the todo column.");
    expect(store.routine(cleanup.id)?.instruction).toBe(current(host, "stuck-crew-cleanup"));

    expect(await backfill()).toEqual(DONE);
    expect(store.routine(grooming.id)?.instruction).toBe("Groom only the todo column.");
  });

  test("a Captain archived in bb is left alone after a reload", async () => {
    const { host, captainId, grooming, backfill } = await olderCaptain();
    await archiveCaptain(host, captainId);
    await host.reload();
    expect(await backfill()).toEqual(DONE);
    expect(host.server.store.routine(grooming.id)).toEqual(grooming);
    expect(refreshLogs(host)).toEqual([]);
  });

  test("a routine that fails twice stops holding maintenance at the 60 s retry, then recovers", async () => {
    const { host, store, grooming, backfill } = await olderCaptain();
    host.automations.down = true;

    const first = await backfill();
    expect(first.complete).toBe(false);
    expect(first.warnings).toEqual([
      expect.stringContaining(`routine ${grooming.id} of Plugins not moved`),
      expect.stringContaining("not moved"),
    ]);
    const second = await backfill();
    expect(second.complete).toBe(true);
    expect(second.warnings).toHaveLength(2);
    expect(store.routine(grooming.id)).toEqual(grooming);

    host.automations.down = false;
    expect(await backfill()).toEqual(DONE);
    expect(store.routine(grooming.id)?.instruction).toBe(current(host, "backlog-grooming"));
  });
});

async function waitFor(check: () => boolean, ms = 1_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

test("maintenance logs skipped scheduled fires without a catch-up burst", async () => {
  const { host, store, create, fire } = await routineHost();
  const routine = await create();
  store.setMaintenance(true, "operator", host.now(), null);
  for (let n = 0; n < 3; n++)
    expect(await fire(routine)).toMatchObject({
      state: "skipped",
      run: { reason: "Captain maintenance" },
    });
  store.setMaintenance(false, "operator", host.now(), null);
  await host.server.check.pass();
  expect(store.routineRuns(routine.id).map((r) => r.status)).toEqual([
    "skipped",
    "skipped",
    "skipped",
  ]);
  expect((await fire(routine)).state).toBe("sent");
});

test("an archive while frozen pauses schedules after maintenance", async () => {
  const { host, store, archive, create, rows, routines } = await routineHost();
  const r = await create();
  store.setMaintenance(true, "operator", host.now(), null);
  await archive();
  expect(rows.get(r.automationId!)?.enabled).toBe(true);
  store.setMaintenance(false, "operator", host.now(), null);
  await routines.maintain();
  expect(rows.get(r.automationId!)?.enabled).toBe(false);
  expect(store.routineEvents()).toEqual([]);
});

test.each(["archived", "deleted"] as const)(
  "fire keeps the maintenance guard until %s Captain cleanup settles",
  async (kind) => {
    const { host, captainId, store, rows, create, fire, gate } = await routineHost();
    const first = await create();
    await create({ name: "Second" });
    host.updateThread(captainId, kind === "archived" ? { archivedAt: 9000 } : { deletedAt: 9000 });
    const release = gate([kind === "archived" ? "automations_get" : "automations_delete"]);
    try {
      await expect(fire(first)).rejects.toThrow(kind);
      await waitFor(() => host.automations.inFlight > 0);
      expect((await host.runCli(["maintenance", "on"])).stderr).toContain("in flight");
    } finally {
      release();
    }
    await waitFor(() => store.routineEvents().length === 0);
    expect(rows.size).toBe(kind === "archived" ? 2 : 0);
    expect([...rows.values()].every((r) => !r.enabled)).toBe(true);
    expect((await host.runCli(["maintenance", "on"])).exitCode).toBe(0);
  },
);

test("failed deferred pauses remain queued until Automations recovers", async () => {
  const { host, store, archive, create, rows, routines } = await routineHost();
  const routine = await create();
  store.setMaintenance(true, "operator", host.now(), null);
  await archive();
  store.setMaintenance(false, "operator", host.now(), null);
  host.automations.failNext.add("automations_pause");
  expect((await routines.maintain()).pending).toBe(true);
  expect(rows.get(routine.automationId!)?.enabled).toBe(true);
  expect(store.routineEvents()).toHaveLength(1);
  host.setNow(host.now() + 60_000);
  await routines.maintain();
  expect(rows.get(routine.automationId!)?.enabled).toBe(false);
  expect(store.routineEvents()).toEqual([]);
});

test("pause retries back off across reloads and never re-read successfully paused schedules", async () => {
  const { host, store, create, archive, rows } = await routineHost();
  await create();
  await create({ name: "Second" });
  store.setMaintenance(true, "operator", host.now(), null);
  await archive();
  store.setMaintenance(false, "operator", host.now(), null);
  const reads = () =>
    host.automations.calls
      .filter((c) => c.method === "automations_get")
      .map((c) => (c.input as { automationId: string }).automationId);
  host.automations.calls.length = 0;
  host.automations.failNext.add("automations_pause");
  await host.server.routines.maintain();
  const failed = [...rows.values()].find((r) => r.enabled)!.id;
  expect(reads()).toHaveLength(2);
  await host.reload();
  for (const minutes of [1, 2, 4, 8, 15, 15]) {
    host.automations.calls.length = 0;
    host.setNow(host.now() + minutes * 60_000 - 1);
    await host.server.routines.maintain();
    expect(reads()).toEqual([]);
    host.setNow(host.now() + 1);
    host.automations.failNext.add("automations_pause");
    await host.server.routines.maintain();
    expect(reads()).toEqual([failed]);
  }
  host.setNow(host.now() + 15 * 60_000);
  await host.server.routines.maintain();
  expect(rows.get(failed)?.enabled).toBe(false);
  expect(host.server.store.routineEvents()).toEqual([]);
});

test.each([true, false])(
  "overlapping archived fires share a single pause pass (first pause fails: %s)",
  async (fail) => {
    const { host, captainId, store, create, fire, gate } = await routineHost();
    const one = await create({ name: "One" });
    const two = await create({ name: "Two" });
    host.updateThread(captainId, { archivedAt: 5000 });
    const { automations } = host;
    automations.calls.length = 0;
    const reads = () =>
      automations.calls
        .filter((call) => call.method === "automations_get")
        .map((call) => (call.input as { automationId: string }).automationId);
    const release = gate(["automations_get"]);
    if (fail) automations.failNext.add("automations_pause");
    try {
      await expect(fire(one)).rejects.toThrow("archived");
      await waitFor(() => automations.inFlight === 1);
      // The gated read holds its routine lock. Either schedule can be first.
      const [held] = reads();
      expect([one.automationId, two.automationId]).toContain(held);
      const other = held === one.automationId ? two : one;
      await expect(fire(other)).rejects.toThrow("archived");
    } finally {
      release();
    }

    // The maintenance guard drains only after both detached cleanups settle.
    await vi.waitFor(async () => {
      expect((await host.runCli(["maintenance", "on"])).exitCode).toBe(0);
    });
    expect(reads().sort()).toEqual([one.automationId, two.automationId].sort());
    expect(automations.calls.filter((call) => call.method === "automations_pause")).toHaveLength(2);
    expect(store.routineEvents()).toHaveLength(fail ? 1 : 0);
    expect(store.duePauses(captainId, host.now())).toHaveLength(0);
    expect(store.duePauses(captainId, host.now() + 60_000)).toHaveLength(fail ? 1 : 0);
  },
);
