import { run } from "../../test/run.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
import {
  captainSession,
  expectCliOk,
  expectCliRefused,
  giveOwnProject,
  newCaptain,
  queuedRow,
  sentTexts,
  runPass,
} from "../../test/test-host.ts";

const SHARED = "proj_captains";
const MOVE = ["switch-model", "--shared-project", "--captain"];
/** Past the two minutes a move leaves free before a routine is due. */
const LATER = 10 * 60_000;

/**
 * A Captain in a project of its own with everything a move has to carry: a
 * neighbour already in the shared project, crew the user stopped, an ask, a
 * note, a review round, a paused routine and files in its old folder.
 */
async function ownSession() {
  const s = await captainSession({
    captainArgs: ["--name", "Plugins", "--repo", "bb-plugins,rampage"],
    tasks: [{ key: "BBP-1", title: "work", description: "Target branch: main" }],
  });
  const { host, captainId: id } = s;
  const own = await giveOwnProject(host, id);
  const neighbour = await newCaptain(host, ["--name", "Neighbour", "--repo", "rampage"]);
  const crew = await s.dispatch("BBP-1");
  host.stopThread(crew);
  host.updateThread(id, { sectionId: "sec_1", pinnedAt: 7 });
  const key = host.captainKey(id);
  host.database().exec(`
    UPDATE captains SET hidden_at=1 WHERE active_thread_id='${id}';
    INSERT INTO captain_icons VALUES('${id}','icon','Star',1);
    INSERT INTO asks(id,captain_id,kind,text,detail,asked_at,message_seq) VALUES('ask','${key}','decision','what','',1,31);
    INSERT INTO review_rounds(captain_id,task_id,repo,target_repo,branch,round,version,base_ref,base_sha,current_sha,reviewer_thread_id,report_floor,findings_json,dispositions_json,accepted_decisions_json,fixture_refs_json,check_evidence_json,final_round,updated_at)
      VALUES('${key}','task','r','r','b',1,1,'main','a','b','thr_r',0,'[]','[]','[]','[]','[]',0,1);
    INSERT INTO notes(id,captain_id,kind,text,detail,posted_at) VALUES('note','${key}','blocker','why','',1);`);
  writeFileSync(join(host.storageRoot, id, "NOTES.md"), "handoff");
  const folder = join(host.captainsDir, "plugins");
  writeFileSync(join(folder, "watch.py"), "mine");
  const store = () => host.server.store;
  const auto = (routineId: string) =>
    host.automations.rows.get(store().routine(routineId)!.automationId!)!;
  const routines = store()
    .routinesOf(id)
    .map((r) => r.id);
  auto(routines[1]!).enabled = false;
  const triggers = routines.map((r) => structuredClone(auto(r).trigger));
  const oldFolders = structuredClone(host.projectFolders.get(own));
  const move = (...extra: string[]) => host.runCli([...MOVE, id, ...extra]);
  const owner = () => host.server.registry.byName("Plugins")!.threadId;

  /** The Captain is whole in one place: a successor in the shared project, or `id` in its own. */
  const expectWhole = async (where: "shared" | "own") => {
    const now = owner();
    const moved = where === "shared";
    expect(now !== id).toBe(moved);
    const home = moved ? SHARED : own;
    expect(store().isMoving(now)).toBe(false);
    expect(store().pendingDelivery(now)).toBeNull();
    expect(store().captain(now)).toMatchObject({ homeProjectId: home, ownProject: !moved });
    expect(host.server.registry.get(now)).toMatchObject({
      homeProjectId: home,
      ownProject: !moved,
    });
    const live = [...host.threads.values()].filter(
      (t) => t.archivedAt === null && t.parentThreadId === null && t.id !== neighbour,
    );
    expect(live.map((t) => [t.id, t.projectId])).toEqual([[now, home]]);
    const autos = [...host.automations.rows.values()].filter((r) =>
      routines.includes(r.execution.env?.["BB_CAPTAIN_ROUTINE_ID"] ?? ""),
    );
    expect(autos.map((r) => r.id).toSorted()).toEqual(
      routines.map((r) => store().routine(r)!.automationId).toSorted(),
    );
    expect(autos.every((r) => r.projectId === home)).toBe(true);
    expect(routines.map((r) => auto(r).trigger)).toEqual(triggers);
    expect(routines.map((r) => auto(r).enabled)).toEqual(routines.map((_, i) => i !== 1));
    expect(
      store()
        .routinesOf(now)
        .map((r) => r.id),
    ).toEqual(routines);
    expect(host.threads.get(crew)).toMatchObject({ parentThreadId: now, status: "idle" });
    expect(host.metadata.get(`${crew} captain`)).toMatchObject({ crew: { captainId: now } });
    // Neither the stopped crew nor the neighbour hears of it, and no Captain's folders are shared.
    expect(sentTexts(host, crew)).toEqual([]);
    expect(sentTexts(host, neighbour)).toEqual([]);
    expect(host.projectFolders.get(SHARED) ?? []).toEqual([]);
    expect(host.projectFolders.get(own)).toEqual(oldFolders);
    for (const table of ["asks", "notes", "captain_repos", "crew_roles", "review_rounds"])
      expect(
        host
          .database()
          .prepare(`SELECT 1 FROM ${table} WHERE captain_id=?`)
          .get(host.captainKey(now)),
        table,
      ).toBeTruthy();
    // A leftover row of the removed table stays as it is.
    expect(host.database().prepare("SELECT * FROM captain_icons").all()).toEqual([
      { thread_id: id, kind: "icon", value: "Star", updated_at: 1 },
    ]);
    expect(store().hiddenCaptainIds()).toEqual([now]);
    expect(readFileSync(join(host.storageRoot, now, "NOTES.md"), "utf8")).toBe("handoff");
    expect(readFileSync(join(folder, "watch.py"), "utf8")).toBe("mine");
    expectCliOk(
      await host.runCli(["drive", "write", "check", "--content", "ok", "--captain", now]),
    );
    expect(sentTexts(host, now)).toEqual([]);
    expect(host.released.filter((r) => r.threadId === now && now !== id)).toHaveLength(
      moved ? 1 : 0,
    );
  };
  /** Nothing was made or changed, beyond the three threads the fixture started. */
  const expectUntouched = async () => {
    expect(host.sdkCalls("threads.spawn")).toHaveLength(3);
    expect(store().modelMove(id)).toBeNull();
    await expectWhole("own");
  };
  const abort = () => host.runCli(["switch-model", "--captain", id, "--abort"]);
  const session = { ...s, id, own, crew, folder, auto, routines, move, abort, owner, store };
  return Object.assign(session, { expectWhole, expectUntouched });
}

// One bb call that fails in each phase of a move, in the order they come.

test("a rerun waits for a routine that is due soon, while its routines are still on", async () => {
  const s = await ownSession();
  const { host } = s;
  const [cron] = s.routines as [string];
  host.sdkGate.before = (path) => {
    if (path === "threads.queuedMessages.list" && host.sdkCalls("threads.spawn").length > 3)
      throw new Error("bb is gone");
  };
  expect((await s.move()).exitCode).toBe(1);
  host.sdkGate.before = null;
  const pending = s.store().modelMove(s.id);
  expect(pending).toMatchObject({ message: null });
  s.auto(cron).nextRunAt = host.now() + 110_000;
  const preview = expectCliOk(await s.move("--dry-run")).stdout;
  expect(preview).toContain(`Blocked: Routine ${cron}`);
  const refusal = expectCliRefused(await s.move(), `Routine ${cron}`);
  for (const advice of [preview, refusal.stderr]) {
    expect(advice).toContain("Rerun after that time");
    expect(advice).not.toContain("pause it first");
  }
  expect(s.auto(cron).enabled).toBe(true);
  expect(s.store().modelMove(s.id)).toEqual(pending);
  s.auto(cron).nextRunAt = host.now() + LATER;
  expectCliOk(await s.move());
  await s.expectWhole("shared");
});

test("archive refuses a Captain in the middle of a move, by name too", async () => {
  const s = await ownSession();
  s.host.archiveFails.add(s.id);
  expect((await s.move()).exitCode).toBe(1);
  s.host.archiveFails.clear();
  s.host.threadFaults.get = new Error("offline");
  expectCliRefused(await s.host.runCli(["archive", "--captain", s.id]), "offline");
  s.host.threadFaults.get = null;
  for (const address of ["Plugins", s.id, s.owner()])
    expect((await s.host.runCli(["archive", "--captain", address])).exitCode).toBe(1);
  expect(s.store().modelMove(s.id)).not.toBeNull();
  expectCliOk(await s.move());
  await s.expectWhole("shared");
});

test.each(["before", "after"])("archive recovers a deleted source %s the switch", async (when) => {
  const { host, id, move, store, crew, owner, routines, own } = await ownSession();
  await run(host.server.routines.maintain());
  host.sdkGate.after = (path) => {
    if (when === "before" && path === "automations_create") throw new Error("answer lost");
  };
  host.archiveFails.add(id);
  expect((await move()).exitCode).toBe(1);
  host.sdkGate.after = null;
  const { successor } = store().modelMove(id)!;
  const current = owner();
  expect(current).toBe(when === "before" ? id : successor);
  host.threads.delete(id);
  await host.emitThread("thread.deleted", { id });
  await run(host.server.routines.maintain());
  const queued = host.queued.get(successor)!;
  if (when === "after") queued[0]!.content[0]!.text = "edited continuation";
  const userMessage = queuedRow("qm_user", "keep me", { kind: "time" });
  queued.push(userMessage);
  expectCliRefused(await move(), `bb captain archive --captain ${id}`);
  // A host without foreign key enforcement won't cascade the journal deletion.
  host.database().exec("PRAGMA foreign_keys = OFF");
  expectCliOk(await host.runCli(["archive", "--captain", id]));
  expect(host.server.registry.byName("Plugins")).toBeNull();
  expect(store().captain(current)?.archivedAt).toBe(host.now());
  expect(store().modelMove(id)).toBeNull();
  expect(
    host.database().prepare("SELECT 1 FROM model_move_steps WHERE source=?").get(id),
  ).toBeUndefined();
  expect(store().holdsDispatch(successor)).toBe(false);
  expect(host.threads.get(successor)?.archivedAt).toBeTruthy();
  expect(host.threads.get(crew)).toMatchObject({
    parentThreadId: null,
    parentNotifications: "off",
  });
  expect(host.released.some((entry) => entry.threadId === successor)).toBe(false);
  expect(host.queued.get(successor)).toEqual([userMessage]);
  expect(host.metadata.get(`${successor} captain`)?.["captain"]).toEqual(
    when === "before" ? undefined : { name: "Plugins" },
  );
  const remaining = [...host.automations.rows.values()].filter((row) =>
    routines.includes(row.execution.env?.["BB_CAPTAIN_ROUTINE_ID"] ?? ""),
  );
  expect(remaining.map((row) => row.projectId)).toEqual(
    routines.map(() => (when === "before" ? own : SHARED)),
  );
  if (when === "before") {
    await run(host.server.routines.maintain());
    expect(store().routinesOf(id)).toEqual([]);
    for (const row of remaining) expect(host.automations.rows.has(row.id)).toBe(false);
  }
});

test.each([false, true])(
  "abort names the edited automation it leaves paused (retry %s)",
  async (retry) => {
    const s = await ownSession();
    const cron = s.routines[0]!;
    const edited = s.auto(cron);
    edited.execution.script = "echo mine";
    edited.name = "My custom schedule";
    s.host.automations.rows.set("auto_running", { ...structuredClone(edited), id: "auto_running" });
    s.host.archiveFails.add(s.id);
    expect((await s.move()).exitCode).toBe(1);
    expect(s.owner()).not.toBe(s.id);
    if (retry) {
      s.host.sdkGate.before = (path) => {
        if (path === "automations_delete") throw new Error("offline");
      };
      expectCliRefused(await s.abort(), "repeat --abort");
      s.host.sdkGate.before = null;
      await s.host.reload();
    }
    const { stderr } = expectCliOk(await s.abort());
    expect(s.host.automations.rows.get(edited.id)).toMatchObject({
      enabled: false,
      execution: { script: "echo mine" },
    });
    expect(s.auto(cron).enabled).toBe(true);
    expect(s.auto(cron).id).not.toBe(edited.id);
    for (const text of [edited.id, edited.name, cron, "paused"]) expect(stderr).toContain(text);
    expect(stderr).not.toContain("auto_running");
  },
);

test("a Captain whose thread is gone breaks no listing and no check, and has nothing to move", async () => {
  const s = await ownSession();
  const { host, id } = s;
  // A run it never answered, long overdue, is what the check would show on its banner.
  host
    .database()
    .prepare(
      `INSERT INTO routine_runs(routine_id,trigger,status,at,outcome_state,wake_text,wake_id)
       VALUES(?,'schedule','sent',0,'pending','w','w1')`,
    )
    .run(s.routines[0]);
  host.setNow(host.now() + 24 * 60 * 60_000);
  expect(s.store().unsurfacedObligations(id, host.now())).not.toEqual([]);
  host.threads.delete(id);
  for (const extra of [[], ["--dry-run"]])
    expectCliRefused(await s.move(...extra), "there is nothing to move");
  expect(host.sdkCalls("threads.spawn")).toHaveLength(3);
  expect(s.store().modelMove(id)).toBeNull();

  expect(await s.rpc("captains")).toMatchObject({ ids: expect.arrayContaining([id]) });
  expectCliOk(await host.runCli(["status", "--captain", id]));
  expectCliOk(await host.runCli(["routine", "list", "--captain", id]));
  expect((await runPass(host)).skipped).toEqual([]);
  expectCliOk(await host.runCli(["archive", "--captain", id]));
  expect(host.server.registry.get(id)).toBeNull();
});
