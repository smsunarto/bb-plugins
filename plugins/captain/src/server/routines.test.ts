import { run } from "../../test/run.ts";
import { ROUTINES_PER_CAPTAIN } from "../core/routines.ts";
import { describe, expect, test, vi } from "vite-plus/test";
import { ROUTINE_ENV, ROUTINE_SCRIPT } from "./automations-client.ts";
import { bodyHash, DEFAULT_ROUTINES, planDefaultRefresh } from "./default-routines.ts";
import { drivePreview, type RoutineOwner } from "./routines.ts";
import type { Repo } from "./store/index.ts";
import {
  captainHost,
  captainSession,
  deferred,
  expectCliOk,
  fireRoutine,
  gateAutomations,
  sentTo,
  sleep,
  type CaptainHost,
  type FakeOptions,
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
});

describe("durability", () => {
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
});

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
