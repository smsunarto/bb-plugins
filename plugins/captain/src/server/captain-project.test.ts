import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { captainSlug, syncCaptainFolders, type ProjectDeps } from "./captain-project.ts";
import { MESSAGE_SEQ_NONE } from "./store.ts";
import { MIGRATE_RETRY } from "./commands/migrate.ts";
import {
  captainHost,
  MAC_HOST,
  newCaptain,
  queuedRow,
  SERVER_HOST,
  type CaptainHost,
  type FakeOptions,
} from "../../test/test-host.ts";

type Json = { results: Record<string, unknown>[] };
const json = (stdout: string) => JSON.parse(stdout) as Json;
const run = (host: CaptainHost, argv: string[], threadId?: string) =>
  host.runCli(argv, threadId === undefined ? {} : { threadId });
const folderPaths = (host: CaptainHost, projectId: string) =>
  (host.projectFolders.get(projectId) ?? []).map((folder) => folder.path);
const checkout = (host: CaptainHost, name: string) => join(host.root, "git", name);
/** Captain threads in the fake bb: its `captain` metadata names one. */
const spawnsOfCaptains = (host: CaptainHost) =>
  [...host.threads.keys()].filter(
    (id) => host.metadata.get(`${id} captain`)?.["captain"] !== undefined,
  );
const projectDeps = (host: CaptainHost): ProjectDeps => ({
  bb: host.bb,
  store: host.server.store,
  registry: host.server.registry,
  captainsDir: host.captainsDir,
});

/**
 * A Captain as one started before BBP-292 is: in the shared "Captains"
 * project, no folders, its routines' automations there too.
 */
async function legacyCaptain(host: CaptainHost, args?: string[]): Promise<string> {
  const captainId = await newCaptain(host, args);
  host.bb.storage
    .database()
    .prepare(
      "UPDATE captains SET home_project_id = 'proj_captains', own_project = 0 WHERE thread_id = ?",
    )
    .run(captainId);
  host.bb.storage
    .database()
    .prepare("UPDATE captain_repos SET folder_path = NULL, folder_source_id = NULL")
    .run();
  host.updateThread(captainId, { projectId: "proj_captains" });
  host.projectFolders.clear();
  host.createdProjects.clear();
  for (const row of host.automations.rows.values()) row.projectId = "proj_captains";
  await host.reload();
  return captainId;
}

describe("each Captain in its own project", () => {
  test("captainSlug is the name in lowercase with other characters as -", () => {
    expect(captainSlug("bb Plugins!")).toBe("bb-plugins");
    expect(captainSlug("  ")).toBe("captain");
  });

  test("new creates <name> Captain at ~/Captains/<slug> with the Drive and each repo's checkout as folders", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins,rampage"]);

    expect(host.threads.get(captainId)?.projectId).toBe("proj_cap_plugins");
    expect(host.server.store.captain(captainId)).toMatchObject({
      homeProjectId: "proj_cap_plugins",
      ownProject: true,
    });
    expect(folderPaths(host, "proj_cap_plugins")).toEqual([
      join(host.storageRoot, captainId),
      checkout(host, "bb-plugins"),
      checkout(host, "rampage"),
    ]);
    expect(host.server.store.repoFolder(captainId, "proj_rampage")).toEqual({
      path: checkout(host, "rampage"),
      sourceId: "src_proj_cap_plugins",
    });

    // A rerun converges: no second project, no duplicate folders.
    const rerun = await run(host, ["new", "--name", "Plugins", "--repo", "bb-plugins"]);
    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expect(rerun.stderr ?? "").not.toContain("warning");
    expect(host.harness.inspection.sdk.callsTo("projects.create")).toHaveLength(1);
    expect(folderPaths(host, "proj_cap_plugins")).toHaveLength(3);
  });

  test("a folder another Captain's project uses, archived or not, is skipped for <slug>-2", async () => {
    const host = await captainHost();
    const first = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins"]);
    await run(host, ["archive", "--captain", first]);
    const second = await newCaptain(host, ["--name", "plugins!", "--repo", "bb-plugins"]);

    expect(host.threads.get(second)?.projectId).toBe("proj_cap_plugins_2");
    expect(existsSync(join(host.captainsDir, "plugins-2"))).toBe(true);
  });

  // Finding 1: any bb project's folder is taken, not only a Captain's.
  test("a folder a user's own bb project uses, or one holding files, is never taken", async () => {
    const host = await captainHost();
    host.createdProjects.set(join(host.captainsDir, "ops"), {
      id: "proj_user_ops",
      name: "Ops notes",
      hostId: SERVER_HOST,
    });
    mkdirSync(join(host.captainsDir, "ops-2"), { recursive: true });
    writeFileSync(join(host.captainsDir, "ops-2", "notes.md"), "mine");

    const captainId = await newCaptain(host, ["--name", "Ops", "--repo", "bb-plugins"]);

    expect(host.threads.get(captainId)?.projectId).toBe("proj_cap_ops_3");
    expect(host.createdProjects.get(join(host.captainsDir, "ops"))?.name).toBe("Ops notes");
  });

  // Finding 1: two Captains whose names share a slug, started at once, get two projects.
  test("two Captains started at once with the same slug get separate projects", async () => {
    const host = await captainHost();
    const [a, b] = await Promise.all([
      run(host, ["new", "--name", "Ops", "--repo", "bb-plugins", "--json"]),
      run(host, ["new", "--name", "Ops!", "--repo", "bb-plugins", "--json"]),
    ]);
    expect(a?.exitCode, a?.stderr).toBe(0);
    expect(b?.exitCode, b?.stderr).toBe(0);
    const homes = [a, b].map((result) => json(result?.stdout ?? "").results[0]?.["homeProjectId"]);
    expect(new Set(homes).size).toBe(2);
  });

  test("a repo with no checkout on the server's machine is linked with a warning and no folder", async () => {
    const host = await captainHost();
    host.projectSources.set("proj_rampage", [{ hostId: MAC_HOST, isDefault: true }]);
    const result = await run(host, ["new", "--name", "Mixed", "--repo", "bb-plugins,rampage"]);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("rampage has no checkout on the bb server's machine");
    expect(folderPaths(host, "proj_cap_mixed")).not.toContain(checkout(host, "rampage"));
  });

  test("when bb cannot add project folders, new warns and still starts the Captain", async () => {
    const options: FakeOptions = { noProjectFolders: true };
    const host = await captainHost(options);
    const result = await run(host, ["new", "--name", "Old", "--repo", "bb-plugins"]);

    expect(result.exitCode).toBe(0);
    // The SDK test host stubs every path, so the missing area shows as a failed call, not absence.
    expect(result.stderr).toMatch(/warning: folders not (added|synced)/u);
    expect(host.released).toHaveLength(1);
  });

  test("repo add adds the repo's folder and repo remove removes it; other folders stay", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins"]);
    const before = folderPaths(host, "proj_cap_plugins");

    const added = await run(host, ["repo", "add", "rampage"], captainId);
    expect(added.exitCode, added.stderr).toBe(0);
    expect(folderPaths(host, "proj_cap_plugins")).toEqual([...before, checkout(host, "rampage")]);

    // The recorded path is removed even after the checkout moved.
    host.projectSources.set("proj_rampage", [{ hostId: MAC_HOST, isDefault: true }]);
    const removed = await run(host, ["repo", "remove", "rampage"], captainId);
    expect(removed.exitCode, removed.stderr).toBe(0);
    expect(folderPaths(host, "proj_cap_plugins")).toEqual(before);
  });

  // Finding 6: the record stays until bb confirms the folder is gone.
  test("repo remove keeps the repo and its folder record when the folder removal fails", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins,rampage"]);

    host.sdkFailing.add("folders.remove");
    const failed = await run(host, ["repo", "remove", "rampage"], captainId);
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain("still a folder of the Captain's project");
    expect(host.server.store.repoFolder(captainId, "proj_rampage")?.path).toBe(
      checkout(host, "rampage"),
    );
    expect(host.server.registry.get(captainId)?.repos).toHaveLength(2);

    host.sdkFailing.delete("folders.remove");
    const retried = await run(host, ["repo", "remove", "rampage"], captainId);
    expect(retried.exitCode, retried.stderr).toBe(0);
    expect(retried.stdout).toContain("removed");
    expect(folderPaths(host, "proj_cap_plugins")).not.toContain(checkout(host, "rampage"));
  });

  // Finding 12: folders go to the source on the Captain's machine, and removal uses the recorded one.
  test("folders use the project source on the server's machine, even when another is the default", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins"]);
    host.projectSources.set("proj_cap_plugins", [{ hostId: MAC_HOST, isDefault: true }]);

    const added = await run(host, ["repo", "add", "rampage"], captainId);
    expect(added.exitCode, added.stderr).toBe(0);
    expect(host.server.store.repoFolder(captainId, "proj_rampage")).toEqual({
      path: checkout(host, "rampage"),
      sourceId: "src_proj_cap_plugins",
    });
    const sources = (host.projectFolders.get("proj_cap_plugins") ?? []).map(
      (folder) => folder.sourceId,
    );
    expect(new Set(sources)).toEqual(new Set(["src_proj_cap_plugins"]));

    const removed = await run(host, ["repo", "remove", "rampage"], captainId);
    expect(removed.exitCode, removed.stderr).toBe(0);
    expect(folderPaths(host, "proj_cap_plugins")).not.toContain(checkout(host, "rampage"));
  });

  // Finding 13: a moved checkout's old folder is removed before the new one is recorded.
  test("when a repo's checkout moves, sync removes the old folder and records the new one", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins,rampage"]);
    const moved = join(host.root, "elsewhere", "rampage");
    host.projectSources.set("proj_rampage", [
      { hostId: SERVER_HOST, isDefault: true, path: moved } as never,
    ]);

    const rerun = await run(host, ["new", "--name", "Plugins", "--repo", "bb-plugins"]);
    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expect(folderPaths(host, "proj_cap_plugins")).toContain(moved);
    expect(folderPaths(host, "proj_cap_plugins")).not.toContain(checkout(host, "rampage"));
    expect(host.server.store.repoFolder(captainId, "proj_rampage")?.path).toBe(moved);

    const removed = await run(host, ["repo", "remove", "rampage"], captainId);
    expect(removed.exitCode, removed.stderr).toBe(0);
    expect(folderPaths(host, "proj_cap_plugins")).not.toContain(moved);
  });

  // Finding 14: a repo already linked still gets its folder.
  test("repo add on a linked repo adds the folder an earlier add left off", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins"]);

    host.sdkFailing.add("folders.add");
    const first = await run(host, ["repo", "add", "rampage"], captainId);
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toContain("not added");
    expect(folderPaths(host, "proj_cap_plugins")).not.toContain(checkout(host, "rampage"));

    host.sdkFailing.delete("folders.add");
    const again = await run(host, ["repo", "add", "rampage"], captainId);
    expect(again.exitCode, again.stderr).toBe(0);
    expect(again.stdout).toContain("exists");
    expect(folderPaths(host, "proj_cap_plugins")).toContain(checkout(host, "rampage"));
    expect(host.server.store.repoFolder(captainId, "proj_rampage")?.path).toBe(
      checkout(host, "rampage"),
    );
  });

  // Finding 15: bb's folder limit is a 409 too, but not a duplicate.
  test("a project at bb's folder limit warns and records no folder", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins"]);
    host.setFolderLimit(2);

    const added = await run(host, ["repo", "add", "rampage"], captainId);
    expect(added.exitCode).toBe(0);
    expect(added.stderr).toContain("can have at most 2 folders");
    expect(host.server.store.repoFolder(captainId, "proj_rampage")).toBeNull();
  });

  // Finding 17: one project list per command, and the Drive syncs without it.
  test("repo add reads the project list once and no project", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins"]);
    const lists = host.projectLists.count;
    const gets = host.sdkReads.projectsGet;

    const added = await run(host, ["repo", "add", "rampage"], captainId);
    expect(added.exitCode, added.stderr).toBe(0);
    expect(host.projectLists.count - lists).toBe(1);
    expect(host.sdkReads.projectsGet - gets).toBe(0);
  });

  test("the Drive folder is added when the project list fails", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins"]);
    host.projectFolders.clear();
    host.sdkFailing.add("projects.list");
    const captain = host.server.registry.get(captainId);
    if (captain === null) throw new Error("no Captain");

    const warnings = await syncCaptainFolders(projectDeps(host), captain, {
      hostId: SERVER_HOST,
    });

    expect(warnings).toEqual(["repo folders not synced: projects.list timed out"]);
    expect(folderPaths(host, "proj_cap_plugins")).toEqual([join(host.storageRoot, captainId)]);
  });

  test("a Captain in the shared project keeps its home on new and repo add, and gets no folders", async () => {
    const host = await captainHost();
    const captainId = await legacyCaptain(host);
    const creates = host.harness.inspection.sdk.callsTo("projects.create").length;

    const rerun = await run(host, ["new", "--name", "Plugins", "--repo", "bb-plugins", "--json"]);
    expect(json(rerun.stdout).results[0]).toMatchObject({
      id: captainId,
      state: "exists",
      homeProjectId: "proj_captains",
    });
    expect(host.harness.inspection.sdk.callsTo("projects.create")).toHaveLength(creates);

    const added = await run(host, ["repo", "add", "rampage"], captainId);
    expect(added.exitCode).toBe(0);
    expect(added.stderr).toContain("lives in the shared Captains project");
    expect(host.projectFolders.size).toBe(0);
  });
});

/** A shared-project Captain with crew on BBPLUGINS-1, one open ask, and its four default routines, one paused. */
async function migrationHost(options: FakeOptions = {}) {
  const host = await captainHost(options);
  const oldId = await legacyCaptain(host);
  host.addTask("BBPLUGINS-1", { title: "Render PR images", description: "Target branch: main" });
  const as = (argv: string[]) => run(host, argv, oldId);
  const dispatched = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
  expect(dispatched.exitCode, dispatched.stderr).toBe(0);
  const crew = String(json(dispatched.stdout).results[0]?.["thread"]);
  const asked = await as([
    "ask",
    "Pick the cache backend",
    "--task",
    "BBPLUGINS-1",
    "--option",
    "Redis",
    "--option",
    "SQLite",
    "--detail",
    "x",
  ]);
  expect(asked.exitCode, asked.stderr).toBe(0);
  const [paused] = host.server.store.routinesOf(oldId);
  const pausedRow = host.automations.rows.get(paused?.automationId ?? "");
  if (pausedRow === undefined) throw new Error("no routine automation");
  pausedRow.enabled = false;
  writeFileSync(join(host.storageRoot, oldId, "CAPTAIN.md"), "Ship on Fridays.");
  return { host, oldId, crew, pausedRoutine: paused?.id ?? "" };
}

const automationsIn = (host: CaptainHost, projectId: string) =>
  [...host.automations.rows.values()].filter((row) => row.projectId === projectId);

/** Hand-off retries a step quickly in tests. */
async function withFastRetry<T>(work: () => Promise<T>): Promise<T> {
  const saved = { ...MIGRATE_RETRY };
  Object.assign(MIGRATE_RETRY, { attempts: 2, delayMs: 1 });
  try {
    return await work();
  } finally {
    Object.assign(MIGRATE_RETRY, saved);
  }
}

/** Hold the routine copies until `release`, so a test can act between the Drive copy and the commit. */
function holdRoutineCopies(host: CaptainHost): () => void {
  let open = () => {};
  host.automations.gate = {
    until: new Promise<void>((resolve) => {
      open = resolve;
    }),
    methods: new Set(["automations_create"]),
  };
  return () => {
    host.automations.gate = null;
    open();
  };
}

describe("bb captain migrate", () => {
  test("a dry run prints what would move and changes nothing", async () => {
    const { host, oldId, crew } = await migrationHost();
    const spawns = spawnsOfCaptains(host).length;

    const result = await run(host, ["migrate", "--captain", oldId, "--dry-run"]);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain(`${oldId}  would-migrate  Plugins`);
    expect(result.stdout).toContain(
      `project  would-create  Plugins Captain  ${join(host.captainsDir, "plugins")}`,
    );
    expect(result.stdout).toMatch(/drive {2}would-copy {2}\d+ files, \d+ bytes/u);
    expect(result.stdout).toMatch(/rows {2}would-move {2}.*asks 1.*task_owners 1/u);
    expect(result.stdout).toContain("(paused)");
    expect(result.stdout).toContain(`crew  would-reparent  ${crew}`);
    expect(spawnsOfCaptains(host)).toHaveLength(spawns);
    expect(host.server.store.migration(oldId)).toBeNull();
    expect(host.threads.get(crew)?.parentThreadId).toBe(oldId);
  });

  test("moves the Captain with its Drive, rows, routines and crew into its own project", async () => {
    const { host, oldId, crew, pausedRoutine } = await migrationHost();
    const routines = host.server.store.routinesOf(oldId).map((routine) => routine.id);
    const taskId = host.tasks.tasks.find((task) => task.key === "BBPLUGINS-1")?.id ?? "";

    const result = await run(host, ["migrate", "--captain", "Plugins", "--json"]);

    expect(result.exitCode, result.stderr).toBe(0);
    const results = json(result.stdout).results;
    expect(results).toContainEqual(expect.objectContaining({ id: crew, state: "reparented" }));
    const done = results.at(-1);
    expect(done).toMatchObject({ state: "migrated", oldThreadId: oldId, routines: 4 });
    const newId = String(done?.["id"]);
    const projectId = String(done?.["projectId"]);

    // The thread, its project and its folders.
    expect(host.threads.get(newId)).toMatchObject({ projectId, title: "Plugins" });
    expect(folderPaths(host, projectId)).toEqual([
      join(host.storageRoot, newId),
      checkout(host, "bb-plugins"),
    ]);
    expect(readFileSync(join(host.storageRoot, newId, "CAPTAIN.md"), "utf8")).toBe(
      "Ship on Fridays.",
    );
    // The old one archived and pointing at its successor; the registry holds only the new one.
    expect(host.threads.get(oldId)?.archivedAt).not.toBeNull();
    expect(host.server.store.captain(oldId)).toMatchObject({ migratedTo: newId });
    expect(host.server.store.captain(newId)).toMatchObject({
      name: "Plugins",
      homeProjectId: projectId,
      ownProject: true,
      archivedAt: null,
      repos: [{ bbProjectId: "proj_plugins", tasksProjectKey: "BBPLUGINS" }],
    });
    expect(host.server.registry.get(oldId)).toBeNull();
    expect(host.server.registry.get(newId)).not.toBeNull();
    // Rows moved.
    expect(host.server.store.pendingAsksOf(newId)).toEqual([
      // Linked to no message: its seq pointed into the old conversation.
      expect.objectContaining({ id: "a1", messageSeq: MESSAGE_SEQ_NONE }),
    ]);
    expect(host.server.store.pendingAsksOf(oldId)).toHaveLength(0);
    expect(host.server.store.ownedTaskIds(newId)).toEqual(new Set([taskId]));
    expect(host.server.store.crewRole(crew)?.captainId).toBe(newId);
    expect(host.threads.get(crew)?.parentThreadId).toBe(newId);
    // Routines: same ids, automations in the new project with the routine's own trigger,
    // paused state kept, none left behind.
    expect(host.server.store.routinesOf(newId).map((routine) => routine.id)).toEqual(routines);
    expect(automationsIn(host, "proj_captains")).toEqual([]);
    expect(automationsIn(host, projectId)).toHaveLength(4);
    for (const routine of host.server.store.routinesOf(newId)) {
      const row = host.automations.rows.get(routine.automationId ?? "");
      expect(row?.projectId).toBe(projectId);
      expect(row?.enabled).toBe(routine.id !== pausedRoutine);
      if ("cron" in routine.schedule) expect(row?.trigger.cron).toBe(routine.schedule.cron);
    }
    expect(host.server.store.cleanups()).toEqual([]);
    // No held first message: migrate sent the prompt itself, once, after the commit.
    expect(host.queued.get(newId)).toEqual([]);
    // With the model its spawn queued: bb refuses a send to a thread that never ran without one.
    expect(host.sent.filter((message) => message.threadId === newId)).toEqual([
      expect.objectContaining({
        text: expect.stringContaining(`You replace ${oldId}`),
        model: "claude-opus-5-5",
      }),
    ]);

    // A rerun says it is done and spawns nothing.
    const spawns = spawnsOfCaptains(host).length;
    const rerun = await run(host, ["migrate", "--captain", oldId]);
    expect(rerun.stdout).toContain(`${oldId}  migrated  to ${newId}`);
    expect(spawnsOfCaptains(host)).toHaveLength(spawns);
  });

  test("crew still under the old thread report to the new Captain", async () => {
    const { host, oldId, crew } = await migrationHost();
    const result = await run(host, ["migrate", "--captain", oldId, "--json"]);
    const newId = String(json(result.stdout).results.at(-1)?.["id"]);
    // As a crew thread migrate never reached would be: its parent and its stamp still the old Captain.
    expect(host.metadata.get(`${crew} captain`)?.["crew"]).toMatchObject({ captainId: newId });
    host.updateThread(crew, { parentThreadId: oldId });
    const stamp = host.metadata.get(`${crew} captain`) ?? {};
    host.metadata.set(`${crew} captain`, {
      ...stamp,
      crew: { ...(stamp["crew"] as Record<string, unknown>), captainId: oldId },
    });
    host.sent.length = 0;

    const report = await run(
      host,
      ["report", "BBPLUGINS-1", "--body", "Final: done", "--json"],
      crew,
    );

    expect(report.exitCode, report.stderr).toBe(0);
    expect(json(report.stdout).results[0]).toMatchObject({ captain: newId });
    expect(host.sent.filter((message) => message.threadId === newId)).not.toHaveLength(0);
    expect(host.sent.filter((message) => message.threadId === oldId)).toHaveLength(0);
  });

  test("refuses while the old Captain or a crew thread has a turn running, and refuses crew", async () => {
    const { host, oldId, crew } = await migrationHost();
    host.updateThread(oldId, { status: "active" });
    const busy = await run(host, ["migrate", "--captain", oldId]);
    expect(busy.exitCode).toBe(1);
    expect(busy.stderr).toContain(`a turn is running in ${oldId}`);

    host.updateThread(oldId, { status: "idle" });
    host.updateThread(crew, { status: "active" });
    const crewBusy = await run(host, ["migrate", "--captain", oldId]);
    expect(crewBusy.exitCode).toBe(1);
    expect(crewBusy.stderr).toContain(`a turn is running in ${crew}`);

    const fromCrew = await run(host, ["migrate", "--captain", oldId], crew);
    expect(fromCrew.exitCode).toBe(1);
    expect(fromCrew.stderr).toContain("crew cannot migrate a Captain");
    // Nothing made, nothing held: no claim, no project, every routine as it was.
    expect(host.server.store.migration(oldId)).toBeNull();
    expect(host.createdProjects.size).toBe(0);
    expect(automationsIn(host, "proj_captains").filter((row) => row.enabled)).toHaveLength(3);
  });

  // Finding 2: one claim per Captain.
  test("two migrations at once: one moves the Captain, the other is refused", async () => {
    const { host, oldId } = await migrationHost();
    const spawns = spawnsOfCaptains(host).length;

    const results = await Promise.all([
      run(host, ["migrate", "--captain", oldId]),
      run(host, ["migrate", "--captain", oldId]),
    ]);

    expect(results.map((result) => result.exitCode).sort()).toEqual([0, 1]);
    expect(results.map((result) => result.stderr).join("")).toContain(
      "another bb captain migrate of the Plugins Captain is running",
    );
    expect(spawnsOfCaptains(host)).toHaveLength(spawns + 1);
    expect(host.server.store.liveCaptains().map((captain) => captain.name)).toEqual(["Plugins"]);
  });

  // Round 1 findings 7 and 10: a failure before the commit rolls back; the rerun copies fresh.
  // Round 2 finding 2: a write during the copy is carried, not lost or refused.
  test("a failure before the commit rolls back, and a rerun starts clean with the Drive as it is then", async () => {
    const { host, oldId, crew } = await migrationHost();
    const oldDrive = join(host.storageRoot, oldId);
    writeFileSync(join(oldDrive, "scratch.md"), "delete me");
    const spawns = spawnsOfCaptains(host).length;

    host.automations.failNext.add("automations_create");
    const failed = await run(host, ["migrate", "--captain", oldId]);

    expect(failed.exitCode).not.toBe(0);
    expect(failed.stdout).toContain("rolled-back");
    expect(failed.stdout).toMatch(/undone {2}removed project proj_cap_plugins/u);
    // The old Captain is as it was: live, routines on as before, no claim, no successor.
    expect(host.server.store.migration(oldId)).toBeNull();
    expect(host.server.registry.get(oldId)).not.toBeNull();
    expect(host.threads.get(crew)?.parentThreadId).toBe(oldId);
    expect(automationsIn(host, "proj_captains").filter((row) => row.enabled)).toHaveLength(3);
    expect(host.deletedProjects).toEqual(["proj_cap_plugins"]);
    expect(spawnsOfCaptains(host)).toHaveLength(spawns);
    // The run's Drive copy goes with it.
    const abandoned = failed.stdout.match(/deleted thread (thr_\w+)/u)?.[1] ?? "";
    expect(abandoned).toMatch(/^thr_/u);
    expect(existsSync(join(host.storageRoot, abandoned))).toBe(false);

    // A file deleted between runs stays deleted; one written during the copy is carried.
    rmSync(join(oldDrive, "scratch.md"));
    const release = holdRoutineCopies(host);
    const second = run(host, ["migrate", "--captain", oldId, "--json"]);
    await expect.poll(() => host.automations.inFlight).toBe(1);
    writeFileSync(join(oldDrive, "NOTES.md"), "written during the copy");
    release();
    const rerun = await second;
    expect(rerun.exitCode, rerun.stderr).toBe(0);
    const newId = String(json(rerun.stdout).results.at(-1)?.["id"]);
    expect(readFileSync(join(host.storageRoot, newId, "NOTES.md"), "utf8")).toBe(
      "written during the copy",
    );
    expect(existsSync(join(host.storageRoot, newId, "scratch.md"))).toBe(false);
    expect(spawnsOfCaptains(host)).toHaveLength(spawns + 1);
  });

  test("a turn in the old Captain during the copy rolls back", async () => {
    const { host, oldId } = await migrationHost();
    const release = holdRoutineCopies(host);
    const first = run(host, ["migrate", "--captain", oldId]);
    await expect.poll(() => host.automations.inFlight).toBe(1);
    host.updateThread(oldId, { statusChangedAt: 99_999 } as never);
    release();
    const failed = await first;

    expect(failed.exitCode).not.toBe(0);
    expect(failed.stdout).toContain(`${oldId} ran a turn during the copy`);
    expect(host.server.store.migration(oldId)).toBeNull();
  });

  // Finding 3: no title matching; a stopped run's claim is undone by its recorded ids.
  test("a claim left by a run that stopped is rolled back by the rerun, which then migrates", async () => {
    const { host, oldId } = await migrationHost();
    const routine = host.server.store
      .routinesOf(oldId)
      .find((each) => host.automations.rows.get(each.automationId ?? "")?.enabled === true);
    if (routine?.automationId == null) throw new Error("no enabled routine");
    // As a server that stopped mid-run leaves it: claimed, one routine fenced off.
    host.server.store.claimMigration(oldId, "gone:1", 1);
    host.server.store.fenceRoutine(oldId, {
      routineId: routine.id,
      oldAutomationId: routine.automationId,
      wasEnabled: true,
    });
    const row = host.automations.rows.get(routine.automationId);
    if (row !== undefined) row.enabled = false;

    const rerun = await run(host, ["migrate", "--captain", oldId, "--json"]);

    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expect(rerun.stderr).toContain(
      `undone from an earlier run: turned routine ${routine.id} back on`,
    );
    const newId = String(json(rerun.stdout).results.at(-1)?.["id"]);
    expect(host.server.store.captain(newId)?.ownProject).toBe(true);
    const copy = host.server.store.routine(routine.id)?.automationId ?? "";
    expect(host.automations.rows.get(copy)?.enabled).toBe(true);
  });

  // Finding 4: a spent one-shot keeps its routine and gets no trigger.
  test("a spent one-shot is kept with no automation, with a note", async () => {
    const { host, oldId } = await migrationHost();
    const [routine] = host.server.store.routinesOf(oldId);
    host.server.store.updateRoutine(routine?.id ?? "", { schedule: { at: 500 } }, 600);

    const result = await run(host, ["migrate", "--captain", oldId, "--json"]);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain(
      `note: routine ${routine?.name} is a spent one-shot: kept with no trigger`,
    );
    const newId = String(json(result.stdout).results.at(-1)?.["id"]);
    expect(host.server.store.routine(routine?.id ?? "")).toMatchObject({
      captainId: newId,
      automationId: null,
    });
    expect(automationsIn(host, "proj_captains")).toEqual([]);
  });

  // Findings 5 and 8: a failed resume holds the claim at that step; nothing starts the new Captain.
  test("a resume that keeps failing stops the hand-off there, and a rerun repeats only the hand-off", async () => {
    const { host, oldId, crew } = await migrationHost();
    host.automations.failing.add("automations_resume");

    const first = await withFastRetry(() => run(host, ["migrate", "--captain", oldId]));

    expect(first.exitCode).not.toBe(0);
    expect(first.stdout).toContain("hand-off-failed  committed; hand-off stopped at routines-on");
    const claim = host.server.store.migration(oldId);
    expect(claim).toMatchObject({ state: "committed", failedStep: "routines-on" });
    const newId = claim?.newId ?? "";
    // Round 2 finding 15: routines go on only after the first message, so it was sent.
    expect(host.queued.get(newId)).toEqual([]);
    expect(host.sent.filter((message) => message.threadId === newId)).toHaveLength(1);
    expect(host.threads.get(oldId)?.archivedAt).toBeNull();
    expect(host.threads.get(crew)?.parentThreadId).toBe(newId);
    const spawns = spawnsOfCaptains(host).length;

    host.automations.failing.delete("automations_resume");
    const rerun = await run(host, ["migrate", "--captain", "Plugins"]);
    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expect(rerun.stdout).toContain(`${newId}  migrated`);
    expect(spawnsOfCaptains(host)).toHaveLength(spawns);
    const projectId = host.server.store.captain(newId)?.homeProjectId ?? "";
    expect(automationsIn(host, projectId).filter((row) => row.enabled)).toHaveLength(3);
    expect(host.threads.get(crew)?.parentThreadId).toBe(newId);
    expect(host.threads.get(oldId)?.archivedAt).not.toBeNull();
    expect(host.sent.filter((message) => message.threadId === newId)).toHaveLength(1);
  });

  // Automations refuses to resume a one-shot whose time has passed, on every try.
  test("a one-shot that comes due before its copy is turned on is kept with no trigger", async () => {
    const { host, oldId } = await migrationHost();
    const routine = host.server.store
      .routinesOf(oldId)
      .find((each) => host.automations.rows.get(each.automationId ?? "")?.enabled === true);
    host.server.store.updateRoutine(routine?.id ?? "", { schedule: { at: 50_000 } }, 1_000);
    host.automations.failing.add("automations_resume");
    const first = await withFastRetry(() => run(host, ["migrate", "--captain", oldId]));
    expect(first.stdout).toContain("hand-off stopped at routines-on");

    host.automations.failing.delete("automations_resume");
    host.setNow(60_000);
    const rerun = await run(host, ["migrate", "--captain", oldId]);

    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expect(rerun.stderr).toContain(
      `note: routine ${routine?.name} came due during the migration and did not fire`,
    );
    expect(host.server.store.routine(routine?.id ?? "")?.automationId).toBeNull();
  });

  test("a rollback leaves a one-shot that came due while off, and still releases the claim", async () => {
    const { host, oldId } = await migrationHost();
    const routine = host.server.store
      .routinesOf(oldId)
      .find((each) => host.automations.rows.get(each.automationId ?? "")?.enabled === true);
    if (routine?.automationId == null) throw new Error("no enabled routine");
    host.server.store.updateRoutine(routine.id, { schedule: { at: 50_000 } }, 1_000);
    host.server.store.claimMigration(oldId, "gone:1", 1);
    host.server.store.fenceRoutine(oldId, {
      routineId: routine.id,
      oldAutomationId: routine.automationId,
      wasEnabled: true,
    });
    host.setNow(60_000);

    const rerun = await run(host, ["migrate", "--captain", oldId]);

    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expect(rerun.stderr).toContain(`${routine.name} came due during the migration`);
    expect(host.server.store.migration(oldId)?.state).toBe("done");
  });

  test("a failure after the commit transaction never rolls back; a rerun finishes", async () => {
    const { host, oldId } = await migrationHost();
    const put = host.server.registry.put.bind(host.server.registry);
    let fails = 2;
    host.server.registry.put = (captain) => {
      if (captain.threadId !== oldId && fails > 0) {
        fails -= 1;
        throw new Error("registry unavailable");
      }
      put(captain);
    };

    const first = await withFastRetry(() => run(host, ["migrate", "--captain", oldId]));

    expect(first.stdout).toContain("hand-off stopped at registry: registry unavailable");
    const claim = host.server.store.migration(oldId);
    expect(claim?.state).toBe("committed");
    expect(host.deletedProjects).toEqual([]);
    expect(host.threads.has(claim?.newId ?? "")).toBe(true);

    const rerun = await run(host, ["migrate", "--captain", oldId]);
    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expect(host.server.registry.get(claim?.newId ?? "")).not.toBeNull();
    expect(host.server.registry.get(oldId)).toBeNull();
  });

  // Finding 11: an old automation changed outside Captain is not deleted.
  test("an old automation repurposed outside Captain is left in place", async () => {
    const { host, oldId } = await migrationHost();
    const [routine] = host.server.store.routinesOf(oldId);
    const row = host.automations.rows.get(routine?.automationId ?? "");
    if (row === undefined) throw new Error("no automation");
    row.execution = { ...row.execution, env: { ...row.execution?.env, EXTRA: "1" } } as never;

    const result = await run(host, ["migrate", "--captain", oldId]);

    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stderr).toContain(`automation ${row.id} was changed outside Captain`);
    expect(host.automations.rows.has(row.id)).toBe(true);
  });

  test("refuses a Captain already in its own project", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const result = await run(host, ["migrate", "--captain", captainId]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("already lives in its own project");
  });
});

/** Patch `fs/promises.readdir` for the ESM bindings migrate imports; returns the restore. */
async function patchReaddir(
  wrap: (base: (...args: never[]) => Promise<unknown>, path: string) => Promise<unknown> | null,
): Promise<() => void> {
  const fs = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const base = fs.default.readdir as unknown as (...args: never[]) => Promise<unknown>;
  (fs.default as { readdir: unknown }).readdir = function (this: unknown, ...args: never[]) {
    return wrap(base.bind(this), String(args[0])) ?? base.apply(this, args);
  };
  syncBuiltinESMExports();
  return () => {
    (fs.default as { readdir: unknown }).readdir = base;
    syncBuiltinESMExports();
  };
}

/** Pause a migrate run at its routine copy; returns the run, its claim, and the release. */
async function migrationAtCopy(host: CaptainHost, oldId: string) {
  const release = holdRoutineCopies(host);
  const running = run(host, ["migrate", "--captain", oldId]);
  await expect.poll(() => host.automations.inFlight).toBe(1);
  const claim = host.server.store.migration(oldId);
  if (claim?.newId == null || claim.projectId === null) throw new Error("no successor yet");
  return { running, release, newId: claim.newId, projectId: claim.projectId };
}

// Review round 2 on 331d6afe: one test per finding, numbered as the review numbers them.
describe("bb captain migrate: the write fence and owned-only rollback", () => {
  test("1: rollback deletes only its own thread, and keeps a project another thread lives in", async () => {
    const { host, oldId } = await migrationHost();
    const at = await migrationAtCopy(host, oldId);
    host.addThread({ id: "thr_user", projectId: at.projectId, title: "ordinary thread" });
    host.automations.failNext.add("automations_create");
    at.release();
    const failed = await at.running;

    expect(failed.exitCode).not.toBe(0);
    expect(host.threads.has("thr_user")).toBe(true);
    expect(host.threads.has(at.newId)).toBe(false);
    expect(host.deletedProjects).toEqual([]);
    expect(failed.stdout).toContain("other threads live in it (thr_user)");
    expect(host.server.store.migration(oldId)).toBeNull();
  });

  test("2: while a run holds the claim, turns and Captain writes to the old Captain stop", async () => {
    const { host, oldId, crew } = await migrationHost();
    const at = await migrationAtCopy(host, oldId);

    await expect(host.dispatch(oldId)).rejects.toThrow("moving to its own project");
    expect(await host.dispatch(crew)).toMatchObject({ delivery: "queued" });
    expect(await host.dispatch(at.newId)).toMatchObject({ delivery: "queued" });
    const write = await run(host, ["drive", "write", "NOTES.md", "--content", "x"], oldId);
    expect(write.exitCode).toBe(1);
    expect(write.stderr).toContain("writing the Drive is paused");
    const repo = await run(host, ["repo", "remove", "rampage"], oldId);
    expect(repo.stderr).toContain("changing repos is paused");

    at.release();
    expect((await at.running).exitCode).toBe(0);
    // Lifted once done: the old thread is archived, and crew and the new Captain take turns.
    expect(await host.dispatch(crew)).toBeNull();
    expect(await host.dispatch(at.newId)).toBeNull();
  });

  test("2: a write to the old Drive after the last pre-commit pass is carried by the hand-off", async () => {
    const { host, oldId } = await migrationHost();
    const old = join(host.storageRoot, oldId);
    mkdirSync(join(old, "subdir"));
    writeFileSync(join(old, "NOTES.md"), "before");
    let visits = 0;
    const restore = await patchReaddir((_base, path) => {
      // The second visit is the pre-commit pass, after it has stamped NOTES.md.
      if (path === join(old, "subdir") && ++visits === 2) {
        writeFileSync(join(old, "NOTES.md"), "after verification");
      }
      return null;
    });
    try {
      const result = await run(host, ["migrate", "--captain", oldId]);
      expect(result.exitCode, result.stderr).toBe(0);
      const newId = host.server.store.migration(oldId)?.newId ?? "";
      expect(readFileSync(join(host.storageRoot, newId, "NOTES.md"), "utf8")).toBe(
        "after verification",
      );
      expect(result.stderr).toContain("carried 1 Drive entries");
      // Unchanged entries keep their stamps through the copy: nothing else is carried.
    } finally {
      restore();
    }
  });

  test("3: a Drive whose root is a folder link is copied through the link; an unreadable one refuses", async () => {
    const { host, oldId } = await migrationHost();
    const path = join(host.storageRoot, oldId);
    writeFileSync(join(path, "NOTES.md"), "keep this");
    renameSync(path, `${path}-data`);
    symlinkSync(`${path}-data`, path);

    const result = await run(host, ["migrate", "--captain", oldId]);
    expect(result.exitCode, result.stderr).toBe(0);
    const newId = host.server.store.migration(oldId)?.newId ?? "";
    expect(readFileSync(join(host.storageRoot, newId, "NOTES.md"), "utf8")).toBe("keep this");

    const other = await migrationHost();
    const dangling = join(other.host.storageRoot, other.oldId);
    rmSync(dangling, { recursive: true });
    symlinkSync(join(other.host.root, "nowhere"), dangling);
    const refused = await run(other.host, ["migrate", "--captain", other.oldId]);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stdout).toContain("cannot be read");
    expect(other.host.server.store.migration(other.oldId)).toBeNull();
    expect(other.host.server.registry.get(other.oldId)).not.toBeNull();
  });

  test("4: a moved checkout whose old folder is not removed is not added; repo remove leaves neither", async () => {
    const host = await captainHost();
    const id = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins,rampage"]);
    const moved = join(host.root, "elsewhere", "rampage");
    host.projectSources.set("proj_rampage", [
      { hostId: "host_server", isDefault: true, path: moved },
    ]);
    host.sdkFailing.add("folders.remove");
    const resync = await run(host, ["new", "--name", "Plugins", "--repo", "rampage"]);
    expect(resync.stderr).toContain(`${moved} is not added until it is`);
    expect(folderPaths(host, "proj_cap_plugins")).not.toContain(moved);
    host.sdkFailing.clear();

    expect((await run(host, ["repo", "remove", "rampage"], id)).exitCode).toBe(0);
    expect(folderPaths(host, "proj_cap_plugins")).not.toContain(moved);
    expect(folderPaths(host, "proj_cap_plugins")).not.toContain(checkout(host, "rampage"));
  });

  test("5: an enabled automation changed outside Captain is neither paused nor fenced", async () => {
    const { host, oldId } = await migrationHost();
    const row = [...host.automations.rows.values()].find((each) => each.enabled);
    if (row === undefined) throw new Error("no enabled automation");
    row.execution = { ...row.execution, env: { ...row.execution?.env, EXTRA: "custom" } } as never;

    const result = await run(host, ["migrate", "--captain", oldId]);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(host.automations.rows.get(row.id)?.enabled).toBe(true);
    expect(
      host.server.store.migrationRoutines(oldId).map((each) => each.oldAutomationId),
    ).not.toContain(row.id);
  });

  test("6: a routine edit during the run is refused, and one that goes around the fence rolls back", async () => {
    const { host, oldId } = await migrationHost();
    const [routine] = host.server.store.routinesOf(oldId);
    if (routine === undefined) throw new Error("no routine");
    const at = await migrationAtCopy(host, oldId);
    const edit = await run(host, ["routine", "update", routine.id, "--cron", "5 16 * * *"], oldId);
    expect(edit.exitCode).toBe(1);
    expect(edit.stderr).toContain("changing routines is paused");
    at.release();
    expect((await at.running).exitCode).toBe(0);
    const latest = host.server.store.routine(routine.id);
    expect(host.automations.rows.get(latest?.automationId ?? "")?.trigger).toMatchObject(
      routine.schedule,
    );

    const other = await migrationHost();
    const [direct] = other.host.server.store.routinesOf(other.oldId);
    const second = await migrationAtCopy(other.host, other.oldId);
    other.host.server.store.updateRoutine(direct?.id ?? "", { name: "renamed" }, 9_999);
    second.release();
    const failed = await second.running;
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stdout).toContain("routines changed during the migration");
    expect(other.host.server.store.migration(other.oldId)).toBeNull();
  });

  test("7: a folder setup failure stops the hand-off before the first message; a rerun adds them", async () => {
    const { host, oldId } = await migrationHost();
    host.sdkFailing.add("folders.add");
    const first = await withFastRetry(() => run(host, ["migrate", "--captain", oldId]));
    expect(first.exitCode).not.toBe(0);
    expect(first.stdout).toContain("hand-off stopped at setup");
    const claim = host.server.store.migration(oldId);
    expect(claim?.state).toBe("committed");
    expect(host.sent.filter((each) => each.threadId === claim?.newId)).toEqual([]);

    host.sdkFailing.clear();
    expect((await run(host, ["migrate", "--captain", oldId])).exitCode).toBe(0);
    expect(folderPaths(host, claim?.projectId ?? "").length).toBeGreaterThan(0);
    expect(host.server.store.migration(oldId)?.state).toBe("done");
  });

  test("8: two repo removes at once run one after the other; the last repo stays", async () => {
    const host = await captainHost();
    const id = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins,rampage"]);
    const results = await Promise.all(
      ["proj_plugins", "proj_rampage"].map((project) => run(host, ["repo", "remove", project], id)),
    );
    expect(results.map((each) => each.exitCode).sort()).toEqual([0, 1]);
    expect(results.map((each) => each.stderr).join("")).toContain("this Captain's only repo");
    expect(host.server.store.captain(id)?.repos).toHaveLength(1);
    expect(host.server.registry.get(id)?.repos).toHaveLength(1);
  });

  test("8: new on a Captain migrate is moving is refused", async () => {
    const { host, oldId } = await migrationHost();
    const at = await migrationAtCopy(host, oldId);
    const resync = await run(host, ["new", "--name", "Plugins", "--repo", "rampage"]);
    expect(resync.exitCode).toBe(1);
    expect(resync.stderr).toContain("changing repos is paused");
    at.release();
    expect((await at.running).exitCode).toBe(0);
  });

  test("9: a rollback that leaves the project keeps its journal; the rerun finishes the cleanup", async () => {
    const { host, oldId } = await migrationHost();
    const at = await migrationAtCopy(host, oldId);
    host.sdkFailing.add("projects.delete");
    host.automations.failNext.add("automations_create");
    at.release();
    const failed = await at.running;

    expect(failed.exitCode).not.toBe(0);
    expect(host.server.store.migration(oldId)).toMatchObject({
      state: "rollback-failed",
      newId: at.newId,
      projectId: at.projectId,
    });
    host.sdkFailing.clear();
    const rerun = await run(host, ["migrate", "--captain", oldId]);
    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expect(rerun.stderr).toContain(`removed project ${at.projectId}`);
    expect(host.deletedProjects).toContain(at.projectId);
  });

  test("10: a failed Drive read waits for every copy worker before rollback removes the copy", async () => {
    const { host, oldId } = await migrationHost();
    const old = join(host.storageRoot, oldId);
    for (let index = 0; index < 40; index += 1) {
      mkdirSync(join(old, `dir${String(index).padStart(2, "0")}`));
    }
    let open = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let newId = "";
    const restore = await patchReaddir((base, path) => {
      if (!path.startsWith(`${old}/dir`)) return null;
      newId = host.server.store.migration(oldId)?.newId ?? newId;
      if (path.endsWith("dir00")) {
        // The siblings stay in their reads a while after this fails.
        setTimeout(open, 30);
        return Promise.reject(new Error("transient I/O failure"));
      }
      return gate.then(() => base(path as never));
    });
    try {
      const result = await run(host, ["migrate", "--captain", oldId]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toContain("transient I/O failure");
      expect(existsSync(join(host.storageRoot, newId))).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(existsSync(join(host.storageRoot, newId))).toBe(false);
    } finally {
      open();
      restore();
    }
  });

  test("11: a hand-off rerun resumes at the failed step and leaves a routine paused since", async () => {
    const { host, oldId } = await migrationHost();
    host.archiveFails.add(oldId);
    const first = await withFastRetry(() => run(host, ["migrate", "--captain", oldId]));
    expect(first.stdout).toContain("hand-off stopped at archive-old");
    const claim = host.server.store.migration(oldId);
    const routine = host.server.store
      .routinesOf(claim?.newId ?? "")
      .find((each) => host.automations.rows.get(each.automationId ?? "")?.enabled === true);
    if (routine === undefined) throw new Error("no routine on");
    expect((await run(host, ["routine", "pause", routine.id], claim?.newId ?? "")).exitCode).toBe(
      0,
    );

    host.archiveFails.clear();
    expect((await run(host, ["migrate", "--captain", oldId])).exitCode).toBe(0);
    expect(host.automations.rows.get(routine.automationId ?? "")?.enabled).toBe(false);
  });

  test("12: the hand-off sends its own prompt, never a user's scheduled message, and holds other turns until then", async () => {
    const { host, oldId } = await migrationHost();
    host.sdkFailing.add("folders.add");
    await withFastRetry(() => run(host, ["migrate", "--captain", oldId]));
    const newId = host.server.store.migration(oldId)?.newId ?? "";
    const userRow = {
      ...queuedRow("qm_user", "user scheduled", { kind: "time" }),
      originPluginId: null,
    };
    host.queued.set(newId, [userRow]);
    expect(await host.dispatch(newId, "a wake")).toMatchObject({ delivery: "queued" });
    host.queued.set(newId, [userRow]);

    host.sdkFailing.clear();
    expect((await run(host, ["migrate", "--captain", oldId])).exitCode).toBe(0);
    expect(host.queued.get(newId)).toEqual([userRow]);
    expect(host.released.filter((each) => each.threadId === newId)).toEqual([]);
    const sent = host.sent.filter((each) => each.threadId === newId);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain(`You replace ${oldId}`);
    expect(await host.dispatch(newId, "a wake")).toBeNull();
  });

  test("13: a first message bb will not unschedule rolls the run back with its thread", async () => {
    const { host, oldId } = await migrationHost();
    const spawns = spawnsOfCaptains(host).length;
    host.sdkFailing.add("queuedMessages.delete");
    const failed = await run(host, ["migrate", "--captain", oldId]);

    expect(failed.exitCode).not.toBe(0);
    expect(failed.stdout).toContain("stopped at build: queued message is claimed");
    expect(spawnsOfCaptains(host)).toHaveLength(spawns);
    expect(host.server.store.migration(oldId)).toBeNull();
  });

  test("14: a folder whose source bb deleted counts as removed", async () => {
    const host = await captainHost();
    const id = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins,rampage"]);
    const folder = host.server.store.repoFolder(id, "proj_rampage");
    if (folder?.sourceId == null) throw new Error("no folder record");
    host.goneSources.add(folder.sourceId);

    const removed = await run(host, ["repo", "remove", "rampage"], id);
    expect(removed.exitCode, removed.stderr).toBe(0);
    expect(host.server.store.repoFolder(id, "proj_rampage")).toBeNull();
  });

  test("15: routines stay off until the first message has left bb's queue", async () => {
    const { host, oldId } = await migrationHost();
    const at = await migrationAtCopy(host, oldId);
    host.queueSends.add(at.newId);
    at.release();
    const first = await withFastRetry(() => at.running);
    expect(first.stdout).toContain("hand-off stopped at routines-on: the first message");
    expect(automationsIn(host, at.projectId).filter((row) => row.enabled)).toEqual([]);

    // bb dispatches it: the row leaves the queue, and the rerun turns routines on.
    host.queueSends.clear();
    host.queued.set(at.newId, []);
    expect((await run(host, ["migrate", "--captain", oldId])).exitCode).toBe(0);
    expect(automationsIn(host, at.projectId).filter((row) => row.enabled)).toHaveLength(3);
    // The queued row was the send: the rerun does not send the prompt again.
    expect(host.sent.filter((each) => each.threadId === at.newId)).toEqual([]);
  });
});

describe("project folders on older bb", () => {
  test("without the folder API, sync warns and touches nothing", async () => {
    const recorded: unknown[] = [];
    const deps = {
      bb: { sdk: { projects: { sources: {}, list: async () => [] } } },
      store: {
        allCaptains: () => [],
        repoFolder: () => null,
        setRepoFolder: (_captain: string, _project: string, folder: unknown) =>
          void recorded.push(folder),
      },
      registry: { driveDir: () => "/drive" },
      captainsDir: "/Captains",
    } as unknown as ProjectDeps;

    const warnings = await syncCaptainFolders(
      deps,
      { threadId: "thr_a", homeProjectId: "proj_a", ownProject: true, repos: [] },
      { hostId: "host_a" },
    );

    expect(warnings).toEqual([
      "folders not added: this bb has no project folders (bb 0.51 or later adds them)",
    ]);
    expect(recorded).toEqual([]);
  });
});
