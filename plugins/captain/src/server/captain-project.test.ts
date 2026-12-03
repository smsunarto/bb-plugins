import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { captainSlug, syncCaptainFolders, type ProjectDeps } from "./captain-project.ts";
import { MESSAGE_SEQ_NONE } from "./store.ts";
import { MIGRATE_RELEASE } from "./commands/migrate.ts";
import {
  captainHost,
  MAC_HOST,
  newCaptain,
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
  host.bb.storage.database().prepare("UPDATE captain_repos SET folder_path = NULL").run();
  host.updateThread(captainId, { projectId: "proj_captains" });
  host.projectFolders.clear();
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
    expect(host.server.store.repoFolder(captainId, "proj_rampage")).toBe(checkout(host, "rampage"));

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
    expect(result.stdout).toMatch(/drive {2}would-copy {2}\d+ files/u);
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
    // Routines: same ids, automations in the new project, paused state kept, none left behind.
    expect(host.server.store.routinesOf(newId).map((routine) => routine.id)).toEqual(routines);
    expect(automationsIn(host, "proj_captains")).toEqual([]);
    const moved = automationsIn(host, projectId);
    expect(moved).toHaveLength(4);
    for (const routine of host.server.store.routinesOf(newId)) {
      const row = host.automations.rows.get(routine.automationId ?? "");
      expect(row?.projectId).toBe(projectId);
      expect(row?.enabled).toBe(routine.id !== pausedRoutine);
    }
    expect(host.server.store.cleanups()).toEqual([]);
    // Its first turn is sent last, once everything moved.
    expect(host.released.at(-1)).toMatchObject({ threadId: newId, registered: true });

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

  test("refuses while the old Captain has a turn running, and refuses crew", async () => {
    const { host, oldId, crew } = await migrationHost();
    host.updateThread(oldId, { status: "active" });
    const busy = await run(host, ["migrate", "--captain", oldId]);
    expect(busy.exitCode).toBe(1);
    expect(busy.stderr).toContain("has a turn running");

    const fromCrew = await run(host, ["migrate", "--captain", oldId], crew);
    expect(fromCrew.exitCode).toBe(1);
    expect(fromCrew.stderr).toContain("crew cannot migrate a Captain");
    expect(host.server.store.migration(oldId)).toBeNull();
  });

  test("a run that fails part way resumes on a rerun with no second thread or automation", async () => {
    const { host, oldId, crew } = await migrationHost();
    const spawns = spawnsOfCaptains(host).length;

    // Fails while copying routines: the thread and Drive are made, nothing moved yet.
    host.automations.failNext.add("automations_create");
    const first = await run(host, ["migrate", "--captain", oldId]);
    expect(first.exitCode).not.toBe(0);
    const newId = host.server.store.migration(oldId)?.newId ?? "";
    expect(newId).toMatch(/^thr_/u);
    expect(host.server.registry.get(oldId)).not.toBeNull();
    expect(host.queued.get(newId)).toHaveLength(1);

    // The old Captain is still live: it writes its Drive and the user resumes a paused routine.
    writeFileSync(join(host.storageRoot, oldId, "CAPTAIN.md"), "Ship on Mondays.");
    const pausedRow = [...host.automations.rows.values()].find(
      (row) => row.projectId === "proj_captains" && !row.enabled,
    );
    if (pausedRow === undefined) throw new Error("no paused routine");
    pausedRow.enabled = true;

    // Fails re-parenting crew: rows moved, the old thread kept, the first turn still held.
    host.updateFails.add(crew);
    const second = await run(host, ["migrate", "--captain", oldId]);
    expect(second.exitCode).not.toBe(0);
    expect(second.stdout).toContain(`${crew}  failed`);
    expect(host.server.store.captain(oldId)?.migratedTo).toBe(newId);
    expect(host.threads.get(oldId)?.archivedAt).toBeNull();
    expect(host.queued.get(newId)).toHaveLength(1);

    // By name, which now finds the new Captain mid-run: it resumes the same run.
    host.updateFails.clear();
    const third = await run(host, ["migrate", "--captain", "Plugins"]);
    expect(third.exitCode, third.stderr).toBe(0);
    expect(third.stdout).toContain(`${newId}  migrated`);
    expect(spawnsOfCaptains(host)).toHaveLength(spawns + 1);
    expect(automationsIn(host, "proj_captains")).toEqual([]);
    expect(automationsIn(host, host.server.store.captain(newId)?.homeProjectId ?? "")).toHaveLength(
      4,
    );
    expect(host.threads.get(crew)?.parentThreadId).toBe(newId);
    expect(host.threads.get(oldId)?.archivedAt).not.toBeNull();
    expect(host.queued.get(newId)).toEqual([]);
    // Taken from the old Captain as it was at the rewrite, not at the first pass.
    expect(readFileSync(join(host.storageRoot, newId, "CAPTAIN.md"), "utf8")).toBe(
      "Ship on Mondays.",
    );
    expect(
      automationsIn(host, host.server.store.captain(newId)?.homeProjectId ?? "").every(
        (row) => row.enabled,
      ),
    ).toBe(true);
  });

  test("a first message bb will not send yet leaves the run open, and a rerun sends it", async () => {
    // The fake reads the options object it was given, so a test can flip it.
    const options: FakeOptions = { queueSendDown: true };
    const { host, oldId } = await migrationHost(options);
    const saved = { ...MIGRATE_RELEASE };
    Object.assign(MIGRATE_RELEASE, { attempts: 2, delayMs: 1 });
    try {
      const first = await run(host, ["migrate", "--captain", oldId]);
      const newId = host.server.store.migration(oldId)?.newId ?? "";
      expect(first.exitCode).not.toBe(0);
      expect(first.stdout).toContain(`${newId}  held`);
      expect(host.threads.get(oldId)?.archivedAt).toBeNull();
      expect(host.server.store.migration(oldId)?.finishedAt).toBeNull();
      expect(host.queued.get(newId)).toHaveLength(1);

      options.queueSendDown = false;
      const rerun = await run(host, ["migrate", "--captain", oldId]);
      expect(rerun.exitCode, rerun.stderr).toBe(0);
      expect(rerun.stdout).toContain(`${newId}  migrated`);
      expect(host.queued.get(newId)).toEqual([]);
      expect(host.threads.get(oldId)?.archivedAt).not.toBeNull();
    } finally {
      Object.assign(MIGRATE_RELEASE, saved);
    }
  });

  test("refuses a Captain already in its own project", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const result = await run(host, ["migrate", "--captain", captainId]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("already lives in its own project");
  });
});

describe("project folders on older bb", () => {
  test("without the folder API, sync warns and touches nothing", async () => {
    const recorded: string[] = [];
    const deps = {
      bb: { sdk: { projects: { sources: {}, list: async () => [] } } },
      store: {
        allCaptains: () => [],
        repoFolder: () => null,
        setRepoFolder: (_captain: string, _project: string, path: string | null) =>
          void recorded.push(String(path)),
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
