import { run } from "../../test/run.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import {
  captainSession,
  expectCliOk,
  expectCliRefused,
  giveOwnProject,
  newCaptain,
  parseCliJson,
  queuedRow,
  sentTexts,
  runPass,
} from "../../test/test-host.ts";

const SHARED = "proj_captains";
const MOVE = ["switch-model", "--shared-project", "--captain"];
const MODEL = ["--provider", "codex", "--model", "gpt-6.3-astra", "--reasoning", "medium"];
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
type Session = Awaited<ReturnType<typeof ownSession>>;

test("one command moves a Captain into the shared project on the same model, with all it has", async () => {
  const s = await ownSession();
  const { host, id, own, move, owner, folder } = s;
  const preview = expectCliOk(await move("--dry-run"));
  expect(preview.stdout).toContain("Spawn in the shared Captains project");
  expect(preview.stdout).not.toContain("keep Automation");
  await s.expectUntouched();

  const result = expectCliOk(await move());
  await s.expectWhole("shared");
  expect(result.stdout).toContain(`${id} → ${owner()} in the shared Captains project`);
  expect(result.stdout).toContain(`The old project ${own} is empty except for its archived chats`);
  expect(result.stdout).toContain(`Its files stay in ${folder}`);
  expect(result.stdout).not.toContain("Warning");
  const spawn = host.sdkCalls("threads.spawn").at(-1)!;
  expect(spawn).toMatchObject({
    projectId: SHARED,
    providerId: "claude-code",
    model: "claude-opus-5-5",
    reasoningLevel: "high",
    environment: { type: "host", workspace: { type: "unmanaged", path: null } },
    pinned: true,
    sectionId: "sec_1",
    title: "Plugins",
  });
  for (const text of [id, folder, host.captainsDir, "bb captain status --all"])
    expect(spawn["prompt"]).toContain(text);
  expect(host.metadata.get(`${owner()} captain`)).toEqual({ captain: { name: "Plugins" } });
  // The new home behaves as any Captain's there: repos come and go without folders.
  expectCliOk(await host.runCli(["repo", "remove", "rampage"], { threadId: owner() }));
  expectCliOk(await host.runCli(["repo", "add", "rampage"], { threadId: owner() }));
  expect(host.projectFolders.get(SHARED) ?? []).toEqual([]);

  // Running it again finds nothing to do.
  const again = parseCliJson(expectCliOk(await host.runCli([...MOVE, "Plugins", "--json"])).stdout);
  expect(again.results[0]).toMatchObject({ state: "exists" });
  expect(host.sdkCalls("threads.spawn")).toHaveLength(4);
});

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

/** bb refuses to send a held message, which is a move's last step. */
const holdFirstMessage = ({ host }: Session) => {
  host.sdkGate.before = (path) => {
    if (path === "threads.queuedMessages.send") throw new Error("queued message is claimed");
  };
};

test("a pending switch of model is finished or undone first", async () => {
  const s = await ownSession();
  const { host, id, own, move, store } = s;
  const plain = ["switch-model", "--captain", id, ...MODEL];
  const finish = `bb captain switch-model --captain ${id} ${MODEL.join(" ")}`;
  host.sdkFailing.add("projects.get");
  expect((await host.runCli(plain)).exitCode).toBe(1);
  host.sdkFailing.clear();
  const refuses = async () => {
    for (const extra of [[], ["--dry-run"], MODEL]) {
      const refused = await move(...extra);
      expectCliRefused(refused, "Finish the pending switch first");
      expect(refused.stderr).toContain(finish);
    }
  };
  const pending = store().modelMove(id);
  expect(pending).not.toBeNull();
  await refuses();
  expect(store().modelMove(id)).toEqual(pending);
  // Committed, with its first message still held.
  holdFirstMessage(s);
  expect((await host.runCli(plain)).exitCode).toBe(1);
  expect(store().pendingDelivery(id)).not.toBeNull();
  await refuses();
  expect(store().pendingDelivery(id)).not.toBeNull();
  host.sdkGate.before = null;
  expectCliOk(await host.runCli(plain));
  expect(store().captain(s.owner())).toMatchObject({ homeProjectId: own, ownProject: true });
});

describe("a routine that comes due during the move", () => {
  const wakes = (s: Session, routineId: string) =>
    [...new Set([s.owner(), s.id])]
      .flatMap((id) => sentTexts(s.host, id))
      .filter((text) => text.startsWith(`[captain] routine ${routineId} `));
  /** The clock passes `at` at the first archive, once the old automations are off. */
  const passes = ({ host }: Session, at: number) => {
    host.sdkGate.before = (path) => {
      if (path === "threads.archive") host.setNow(at + 1);
    };
  };

  test("a one-shot is reported as missed, and one already spent gets no copy", async () => {
    const s = await ownSession();
    const { host, id, store } = s;
    const { threadId, name, homeProjectId } = store().captain(id)!;
    const once = (label: string, at: number) =>
      run(
        host.server.routines.create(
          { threadId, name, homeProjectId },
          { name: label, instruction: "Check", schedule: { at } },
        ),
      );
    const spent = await once("Spent", host.now() + 1);
    const soon = await once("Soon", host.now() + LATER);
    host.setNow(host.now() + 2);
    s.auto(spent.id).enabled = false;
    passes(s, soon.automation!.nextRunAt!);
    const result = expectCliOk(await s.move());
    host.sdkGate.before = null;
    expect(s.owner()).not.toBe(id);
    expect(store().captain(s.owner())).toMatchObject({ homeProjectId: SHARED });
    expect(result.stdout).toContain(`routine ${soon.id} "Soon" was due`);
    expect(result.stdout).not.toContain(`routine ${spent.id}`);
    expect(result.stdout).not.toContain(`routine run ${soon.id}`);
    expect(store().routine(spent.id)!.automationId).toBeNull();
    // The old project keeps none of them, and the shared one has one copy of each still ahead.
    const mine = new Set([...s.routines, spent.id, soon.id]);
    const left = [...host.automations.rows.values()].filter((row) =>
      mine.has(row.execution.env?.["BB_CAPTAIN_ROUTINE_ID"] ?? ""),
    );
    expect(left.filter((row) => row.projectId === s.own)).toEqual([]);
    expect(
      left.map((row) => [row.projectId, row.execution.env?.["BB_CAPTAIN_ROUTINE_ID"], row.enabled]),
    ).toEqual(
      expect.arrayContaining([
        ...s.routines.map((r, i) => [SHARED, r, i !== 1]),
        [SHARED, soon.id, false],
      ]),
    );
    expect(left).toHaveLength(s.routines.length + 1);
    expect(wakes(s, soon.id)).toEqual([]);
    const view = await run(host.server.routines.view(store().routine(soon.id)!));
    expect(view).toMatchObject({ done: false, automation: { enabled: false } });
  });
});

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
