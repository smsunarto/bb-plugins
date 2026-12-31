import { run } from "../../test/run.ts";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { START_EXPIRY_MS } from "./store/starts.ts";
import {
  captainSession,
  expectCliOk,
  expectCliRefused,
  fireRoutine,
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

test("it can change the model too, and refuses half a model or one for a Captain already there", async () => {
  const s = await ownSession();
  expectCliRefused(await s.move("--model", "gpt-6.3-astra"), "Missing model settings");
  expectCliOk(await s.move(...MODEL));
  await s.expectWhole("shared");
  expect(s.host.sdkCalls("threads.spawn").at(-1)).toMatchObject({
    projectId: SHARED,
    providerId: "codex",
    model: "gpt-6.3-astra",
    reasoningLevel: "medium",
  });
  expectCliRefused(await s.host.runCli([...MOVE, "Plugins", ...MODEL]), "drop --shared-project");
});

describe("a refusal makes nothing", () => {
  const reasons: Record<string, [says: string | RegExp, stop: (s: Session) => void]> = {
    "a busy Captain": ["status=active", (s) => s.host.updateThread(s.id, { status: "active" })],
    "a routine that runs": ["is running", (s) => (s.auto(s.routines[0]!).running = true)],
    "a routine due within two minutes": [
      /is due at 1970-01-01T00:0.*or pause it first/,
      (s) => (s.auto(s.routines[0]!).nextRunAt = s.host.now() + 110_000),
    ],
  };
  test.each(Object.entries(reasons))("%s", async (_, [says, stop]) => {
    const s = await ownSession();
    // No shared project yet: a refusal must not make it either.
    s.host.createdProjects.delete(s.host.captainsDir);
    const made = s.host.sdkCalls("projects.create").length;
    stop(s);
    expect(expectCliOk(await s.move("--dry-run")).stdout).toMatch(says);
    expectCliRefused(await s.move(), says);
    expect(s.host.sdkCalls("projects.create")).toHaveLength(made);
    s.host.updateThread(s.id, { status: "idle" });
    await s.expectUntouched();
  });
});

test("a routine the user paused does not hold up the move", async () => {
  const s = await ownSession();
  s.auto(s.routines[1]!).nextRunAt = s.host.now();
  expectCliOk(await s.move());
  await s.expectWhole("shared");
});

test("the shared project is found however its folder is written", async () => {
  const s = await ownSession();
  const shared = s.host.createdProjects.get(s.host.captainsDir)!;
  s.host.createdProjects.delete(s.host.captainsDir);
  s.host.createdProjects.set(`${s.host.captainsDir}/`, shared);
  const result = expectCliOk(await s.host.runCli([...MOVE, "Neighbour"]));
  expect(result.stdout).toContain("already in the shared Captains project");
  expect(s.host.sdkCalls("threads.spawn")).toHaveLength(3);
});

test("the old project is not called empty while something else still lives there", async () => {
  const s = await ownSession();
  await s.host.bb.sdk.plugins.callRpc({
    pluginId: "automations",
    method: "automations_create",
    input: { projectId: s.own, name: "Wisp · Review", trigger: {}, execution: { mode: "script" } },
    outputSchema: { parse: (value: unknown) => value } as never,
  });
  const result = expectCliOk(await s.move());
  expect(result.stdout).toContain(`Keep the old project ${s.own}: it still holds automation`);
  expect(result.stdout).toContain("Wisp · Review");
  expect(result.stdout).not.toContain("can delete it");
});

// One bb call that fails in each phase of a move, in the order they come.
const PHASES = {
  "holding the first message": "threads.queuedMessages.list",
  "pausing the routines": "automations_pause",
  "copying the routines": "automations_create",
  "moving the crew": "threads.update",
  "archiving the old thread": "threads.archive",
  "switching the copies on": "automations_resume",
};
describe.each(Object.entries(PHASES))("a move that fails at %s", (_, call) => {
  /** From the successor's start on, `call` fails: before bb did it, or with its answer lost. */
  const interrupted = async (when: "before" | "after") => {
    const s = await ownSession();
    const gate = s.host.sdkGate;
    let spawned = false;
    let failed = false;
    gate.after = (path) => {
      spawned ||= path === "threads.spawn";
      if (when === "after" && spawned && !failed && path === call) {
        failed = true;
        throw new Error("bb is gone");
      }
    };
    gate.before = (path) => {
      if (when === "before" && spawned && path === call) throw new Error("bb is gone");
    };
    const { exitCode, stderr } = await s.move();
    gate.before = gate.after = null;
    expect(exitCode).toBe(1);
    // It says it is not finished, and names both ways on.
    expect(stderr).toContain(`bb captain switch-model --captain ${s.id} --shared-project`);
    expect(stderr).toContain(`bb captain switch-model --captain ${s.id} --abort`);
    expect(s.store().modelMove(s.id)).not.toBeNull();
    // Nothing finishes or undoes it by itself, also not after a reload.
    await s.host.reload();
    await run(s.host.server.routines.maintain());
    expect(s.store().modelMove(s.id)).not.toBeNull();
    return s;
  };
  test.each(["before", "after"] as const)("%s: the same command finishes it", async (when) => {
    const s = await interrupted(when);
    expect((await s.move("--dry-run")).exitCode).toBe(0);
    expectCliOk(await s.move());
    await s.expectWhole("shared");
  });
  test.each(["before", "after"] as const)("%s: --abort undoes it", async (when) => {
    const s = await interrupted(when);
    expectCliOk(await s.abort());
    await s.expectWhole("own");
    expectCliOk(await s.move());
    await s.expectWhole("shared");
  });
});

test("a plugin started during the move knows where the Captain went", async () => {
  const s = await ownSession();
  let next: ReturnType<typeof s.host.startNext> | undefined;
  s.host.sdkGate.before = (path) => {
    if (path === "automations_pause") next ??= s.host.startNext();
  };
  expectCliOk(await s.move());
  const { registry } = await next!;
  expect(registry.byName("Plugins")).toMatchObject({ threadId: s.owner(), homeProjectId: SHARED });
  expect(registry.get(s.id)).toBeNull();
});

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

test("a start bb has not confirmed holds up the move, and one that ran out goes along", async () => {
  const s = await ownSession();
  const { host, id, store } = s;
  store().openStart({
    id: "start_1",
    captainId: id,
    taskId: "task_9",
    taskKey: "BBP-9",
    role: "implement",
    rung: null,
    baseBranch: null,
    startedAt: host.now(),
    ruleId: 0,
    round: null,
    restarts: null,
  });
  const says = "has not said yet whether it started the implement thread for BBP-9";
  expect(expectCliOk(await s.move("--dry-run")).stdout).toContain(says);
  expectCliRefused(await s.move(), says);
  await s.expectUntouched();
  host.setNow(host.now() + START_EXPIRY_MS);
  expectCliOk(await s.move());
  await s.expectWhole("shared");
  expect(
    host.database().prepare("SELECT captain_id FROM crew_starts WHERE id='start_1'").get(),
  ).toEqual({ captain_id: host.captainKey(s.owner()) });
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

test("a missing source takes precedence over an unavailable automation service", async () => {
  const { host, id, move, store } = await ownSession();
  host.automations.failNext.add("automations_pause");
  expect((await move()).exitCode).toBe(1);
  expect(store().modelMove(id)).toMatchObject({ message: null });
  host.threads.delete(id);
  host.automations.down = true;
  const calls = host.automations.calls.length;
  expectCliRefused(await move(), `bb captain archive --captain ${id}`);
  expect(host.automations.calls).toHaveLength(calls);
});

test("a missing source leaves only the archive command as advice", async () => {
  const { host, id, move, abort } = await ownSession();
  host.archiveFails.add(id);
  expect((await move()).exitCode).toBe(1);
  host.threads.delete(id);
  for (const result of [
    await move(),
    await move(...MODEL),
    await move("--dry-run"),
    await abort(),
  ]) {
    expectCliRefused(result, `bb captain archive --captain ${id}`);
    expect(result.stderr).not.toContain("bb captain switch-model");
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

test.each(["commit", "abort"] as const)(
  "an automation the user made from a routine's is left alone, on %s",
  async (outcome) => {
    const s = await ownSession();
    const [cron] = s.routines as [string];
    const mine = (id: string, projectId: string) => {
      const row = structuredClone(s.auto(cron));
      Object.assign(row, { id, projectId, enabled: false });
      row.execution.script = "echo mine";
      s.host.automations.rows.set(id, row);
      return structuredClone(row);
    };
    const rows = [mine("auto_mine_own", s.own), mine("auto_mine_shared", SHARED)];
    if (outcome === "abort") s.host.archiveFails.add(s.id);
    const { exitCode } = await s.move();
    expect(exitCode).toBe(outcome === "abort" ? 1 : 0);
    if (outcome === "abort") expect(expectCliOk(await s.abort()).stderr).toBe("");
    for (const row of rows) {
      expect(s.host.automations.rows.get(row.id)).toEqual(row);
      s.host.automations.rows.delete(row.id);
    }
    await s.expectWhole(outcome === "commit" ? "shared" : "own");
  },
);

test("a lost answer to the spawn says what may be left, and a rerun moves the Captain", async () => {
  const s = await ownSession();
  s.host.sdkGate.after = (path) => {
    if (path === "threads.spawn") throw new Error("answer lost");
  };
  expectCliRefused(await s.move(), 'A thread named "Plugins" may be left in the Captains project');
  s.host.sdkGate.after = null;
  const left = [...s.host.threads.values()].find(
    (t) => t.projectId === SHARED && t.title === "Plugins",
  );
  s.host.updateThread(left!.id, { archivedAt: 1 });
  await s.expectWhole("own");
  expectCliOk(await s.move());
  await s.expectWhole("shared");
});

/** bb refuses to send a held message, which is a move's last step. */
const holdFirstMessage = ({ host }: Session) => {
  host.sdkGate.before = (path) => {
    if (path === "threads.queuedMessages.send") throw new Error("queued message is claimed");
  };
};

test("a first message that did not go out is delivered by the same command", async () => {
  const s = await ownSession();
  holdFirstMessage(s);
  expectCliRefused(await s.move(), "same arguments to deliver");
  expect(s.owner()).not.toBe(s.id);
  expectCliRefused(await s.abort(), "already committed");
  s.host.sdkGate.before = null;
  // The old thread is not needed for it any more.
  s.host.threads.delete(s.id);
  expectCliOk(await s.move());
  await s.expectWhole("shared");
});

test.each(["automations_list", "automations_delete", "automations_resume"])(
  "an undo stopped by %s stays pending, says so, and ends when it is repeated",
  async (call) => {
    const s = await ownSession();
    s.host.archiveFails.add(s.id);
    expect((await s.move()).exitCode).toBe(1);
    s.host.archiveFails.clear();
    s.host.sdkGate.before = (path) => {
      if (path === call) throw new Error("Automations is gone");
    };
    expectCliRefused(await s.abort(), "the move is still pending");
    expectCliRefused(await s.move(), "repeat --abort");
    expect(s.store().modelMove(s.id)).not.toBeNull();
    s.host.sdkGate.before = null;
    expectCliOk(await s.abort());
    await s.expectWhole("own");
  },
);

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

  test.each(["commit", "abort"] as const)("is named and not fired, on %s", async (outcome) => {
    const s = await ownSession();
    const [cron, paused] = s.routines as [string, string];
    const at = s.host.now() + LATER;
    s.auto(cron).nextRunAt = at;
    s.auto(paused).nextRunAt = at;
    passes(s, at);
    if (outcome === "abort") s.host.archiveFails.add(s.id);
    let result = await s.move();
    if (outcome === "abort") {
      expect(result.exitCode).toBe(1);
      result = await s.abort();
    }
    expectCliOk(result);
    s.host.sdkGate.before = null;
    const said = `${result.stdout}${result.stderr}`;
    expect(said).toContain(`routine ${cron}`);
    expect(said).toContain(`was due at ${new Date(at).toISOString()}`);
    expect(said).not.toContain(`routine ${paused}`);
    expect(wakes(s, cron)).toEqual([]);
    await s.expectWhole(outcome === "commit" ? "shared" : "own");
    // Its next run is an ordinary one.
    await fireRoutine(s.host, cron, s.store().routine(cron)!.automationId!);
    expect(wakes(s, cron)).toHaveLength(1);
  });

  test("is named when only the first message is left to deliver", async () => {
    const s = await ownSession();
    const [cron] = s.routines as [string];
    const at = s.host.now() + LATER;
    s.auto(cron).nextRunAt = at;
    s.host.sdkGate.before = (path) => {
      if (path === "threads.archive") s.host.setNow(at + 1);
      if (path === "threads.queuedMessages.send") throw new Error("queued message is claimed");
    };
    const { exitCode, stderr } = await s.move();
    s.host.sdkGate.before = null;
    expect(exitCode).toBe(1);
    expect(stderr).toContain("queued message is claimed");
    expect(stderr).toContain(`routine ${cron}`);
    const rerun = expectCliOk(await s.move());
    expect(rerun.stdout).not.toContain("was due at");
    await s.expectWhole("shared");
  });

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

test("an ordinary switch in the shared project says nothing of a move between projects", async () => {
  const s = await ownSession();
  expectCliOk(await s.host.runCli(["switch-model", "--captain", "Neighbour", ...MODEL]));
  const spawn = s.host.sdkCalls("threads.spawn").at(-1)!;
  expect(spawn).toMatchObject({ projectId: SHARED, environment: { type: "reuse" } });
  expect(spawn["prompt"]).not.toContain("Captains project");
  expect(existsSync(s.folder)).toBe(true);
});
