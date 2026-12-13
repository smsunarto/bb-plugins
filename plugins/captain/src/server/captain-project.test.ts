import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { captainSlug, syncCaptainFolders, type ProjectDeps } from "./captain-project.ts";
import {
  captainHost,
  captainSession,
  MAC_HOST,
  newCaptain,
  parseCliJson as json,
  SERVER_HOST,
  type CaptainHost,
} from "../../test/test-host.ts";

const PLUGINS_HOME = "proj_cap_plugins";
const folderPaths = (host: CaptainHost, projectId = PLUGINS_HOME) =>
  (host.projectFolders.get(projectId) ?? []).map((folder) => folder.path);
const checkout = (host: CaptainHost, name: string) => join(host.root, "git", name);
const expectOk = (result: { exitCode: number; stderr?: string }) =>
  expect(result.exitCode, result.stderr).toBe(0);

async function projectSession(repos = "bb-plugins") {
  const s = await captainSession({ captainArgs: ["--name", "Plugins", "--repo", repos] });
  return {
    ...s,
    rampage: checkout(s.host, "rampage"),
    folders: (projectId = PLUGINS_HOME) => folderPaths(s.host, projectId),
    rampageFolder: () => s.host.server.store.repoFolder(s.captainId, "proj_rampage"),
    addRampage: () => s.as(["repo", "add", "rampage"]),
    removeRampage: () => s.as(["repo", "remove", "rampage"]),
    moveRampage: () => {
      const moved = join(s.host.root, "elsewhere", "rampage");
      s.host.projectSources.set("proj_rampage", [
        { hostId: SERVER_HOST, isDefault: true, path: moved },
      ]);
      return moved;
    },
  };
}
const twoRepoSession = () => projectSession("bb-plugins,rampage");

/**
 * A Captain as one started before BBP-292 is: in the shared "Captains"
 * project, no folders, its routines' automations there too.
 */
async function legacyCaptain(host: CaptainHost): Promise<string> {
  const captainId = await newCaptain(host);
  const db = host.bb.storage.database();
  db.prepare(
    "UPDATE captains SET home_project_id = 'proj_captains', own_project = 0 WHERE thread_id = ?",
  ).run(captainId);
  db.prepare("UPDATE captain_repos SET folder_path = NULL, folder_source_id = NULL").run();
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
    const s = await twoRepoSession();
    expect(s.host.threads.get(s.captainId)?.projectId).toBe(PLUGINS_HOME);
    expect(s.host.server.store.captain(s.captainId)).toMatchObject({
      homeProjectId: PLUGINS_HOME,
      ownProject: true,
    });
    expect(s.folders()).toEqual([
      join(s.host.storageRoot, s.captainId),
      checkout(s.host, "bb-plugins"),
      s.rampage,
    ]);
    expect(s.rampageFolder()).toEqual({ path: s.rampage, sourceId: "src_proj_cap_plugins" });

    // A rerun converges: no second project, no duplicate folders.
    const rerun = await s.run(["new", "--name", "Plugins", "--repo", "bb-plugins"]);
    expectOk(rerun);
    expect(rerun.stderr ?? "").not.toContain("warning");
    expect(s.host.harness.inspection.sdk.callsTo("projects.create")).toHaveLength(1);
    expect(s.folders()).toHaveLength(3);
  });

  test("a folder another Captain's project uses, archived or not, is skipped for <slug>-2", async () => {
    const { host, captainId, run } = await projectSession();
    await run(["archive", "--captain", captainId]);
    const second = await newCaptain(host, ["--name", "plugins!", "--repo", "bb-plugins"]);
    expect(host.threads.get(second)?.projectId).toBe("proj_cap_plugins_2");
    expect(existsSync(join(host.captainsDir, "plugins-2"))).toBe(true);
  });

  // Finding 1: any bb project's folder is taken, not only a Captain's.
  test("a folder a user's own bb project uses, or one holding files, is never taken", async () => {
    const host = await captainHost();
    const opsDir = join(host.captainsDir, "ops");
    host.createdProjects.set(opsDir, {
      id: "proj_user_ops",
      name: "Ops notes",
      hostId: SERVER_HOST,
    });
    mkdirSync(join(host.captainsDir, "ops-2"), { recursive: true });
    writeFileSync(join(host.captainsDir, "ops-2", "notes.md"), "mine");

    const captainId = await newCaptain(host, ["--name", "Ops", "--repo", "bb-plugins"]);
    expect(host.threads.get(captainId)?.projectId).toBe("proj_cap_ops_3");
    expect(host.createdProjects.get(opsDir)?.name).toBe("Ops notes");
  });

  // Finding 1: two Captains whose names share a slug, started at once, get two projects.
  test("two Captains started at once with the same slug get separate projects", async () => {
    const host = await captainHost();
    const results = await Promise.all(
      ["Ops", "Ops!"].map((name) =>
        host.runCli(["new", "--name", name, "--repo", "bb-plugins", "--json"]),
      ),
    );
    for (const result of results) expectOk(result);
    expect(new Set(results.map((r) => json(r.stdout).results[0]?.["homeProjectId"])).size).toBe(2);
  });

  test("a repo with no checkout on the server's machine is linked with a warning and no folder", async () => {
    const host = await captainHost();
    host.projectSources.set("proj_rampage", [{ hostId: MAC_HOST, isDefault: true }]);
    const result = await host.runCli(["new", "--name", "Mixed", "--repo", "bb-plugins,rampage"]);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("rampage has no checkout on the bb server's machine");
    expect(folderPaths(host, "proj_cap_mixed")).not.toContain(checkout(host, "rampage"));
  });

  test("when bb cannot add project folders, new warns and still starts the Captain", async () => {
    const host = await captainHost({ noProjectFolders: true });
    const result = await host.runCli(["new", "--name", "Old", "--repo", "bb-plugins"]);
    expect(result.exitCode).toBe(0);
    // The SDK test host stubs every path, so the missing area shows as a failed call, not absence.
    expect(result.stderr).toMatch(/warning: folders not (added|synced)/u);
    expect(host.released).toHaveLength(1);
  });

  test("repo add adds the repo's folder and repo remove removes it; other folders stay", async () => {
    const s = await projectSession();
    const before = s.folders();
    expectOk(await s.addRampage());
    expect(s.folders()).toEqual([...before, s.rampage]);
    // The recorded path is removed even after the checkout moved.
    s.host.projectSources.set("proj_rampage", [{ hostId: MAC_HOST, isDefault: true }]);
    expectOk(await s.removeRampage());
    expect(s.folders()).toEqual(before);
  });

  // Finding 6: the record stays until bb confirms the folder is gone.
  test("repo remove keeps the repo and its folder record when the folder removal fails", async () => {
    const s = await twoRepoSession();
    s.host.sdkFailing.add("folders.remove");
    const failed = await s.removeRampage();
    expect(failed.exitCode).toBe(1);
    expect(failed.stderr).toContain("still a folder of the Captain's project");
    expect(s.rampageFolder()?.path).toBe(s.rampage);
    expect(s.host.server.registry.get(s.captainId)?.repos).toHaveLength(2);

    s.host.sdkFailing.delete("folders.remove");
    const retried = await s.removeRampage();
    expectOk(retried);
    expect(retried.stdout).toContain("removed");
    expect(s.folders()).not.toContain(s.rampage);
  });

  // Finding 12: folders go to the source on the Captain's machine, and removal uses the recorded one.
  test("folders use the project source on the server's machine, even when another is the default", async () => {
    const s = await projectSession();
    s.host.projectSources.set(PLUGINS_HOME, [{ hostId: MAC_HOST, isDefault: true }]);

    expectOk(await s.addRampage());
    expect(s.rampageFolder()).toEqual({ path: s.rampage, sourceId: "src_proj_cap_plugins" });
    const sources = (s.host.projectFolders.get(PLUGINS_HOME) ?? []).map((f) => f.sourceId);
    expect(new Set(sources)).toEqual(new Set(["src_proj_cap_plugins"]));

    expectOk(await s.removeRampage());
    expect(s.folders()).not.toContain(s.rampage);
  });

  // Finding 13: a moved checkout's old folder is removed before the new one is recorded.
  test("when a repo's checkout moves, sync removes the old folder and records the new one", async () => {
    const s = await twoRepoSession();
    const moved = s.moveRampage();

    expectOk(await s.run(["new", "--name", "Plugins", "--repo", "bb-plugins"]));
    expect(s.folders()).toContain(moved);
    expect(s.folders()).not.toContain(s.rampage);
    expect(s.rampageFolder()?.path).toBe(moved);

    expectOk(await s.removeRampage());
    expect(s.folders()).not.toContain(moved);
  });

  // Finding 14: a repo already linked still gets its folder.
  test("repo add on a linked repo adds the folder an earlier add left off", async () => {
    const s = await projectSession();
    s.host.sdkFailing.add("folders.add");
    const first = await s.addRampage();
    expect(first.exitCode).toBe(0);
    expect(first.stderr).toContain("not added");
    expect(s.folders()).not.toContain(s.rampage);

    s.host.sdkFailing.delete("folders.add");
    const again = await s.addRampage();
    expectOk(again);
    expect(again.stdout).toContain("exists");
    expect(s.folders()).toContain(s.rampage);
    expect(s.rampageFolder()?.path).toBe(s.rampage);
  });

  // Finding 15: bb's folder limit is a 409 too, but not a duplicate.
  test("a project at bb's folder limit warns and records no folder", async () => {
    const s = await projectSession();
    s.host.setFolderLimit(2);
    const added = await s.addRampage();
    expect(added.exitCode).toBe(0);
    expect(added.stderr).toContain("can have at most 2 folders");
    expect(s.rampageFolder()).toBeNull();
  });

  // Finding 17: one project list per command, and the Drive syncs without it.
  test("repo add reads the project list once and no project", async () => {
    const s = await projectSession();
    const [lists, gets] = [
      s.host.sdkCalls("projects.list").length,
      s.host.sdkCalls("projects.get").length,
    ];
    expectOk(await s.addRampage());
    expect(s.host.sdkCalls("projects.list").length - lists).toBe(1);
    expect(s.host.sdkCalls("projects.get").length - gets).toBe(0);
  });

  test("the Drive folder is added when the project list fails", async () => {
    const s = await projectSession();
    s.host.projectFolders.clear();
    s.host.sdkFailing.add("projects.list");
    const { store, registry } = s.host.server;
    const warnings = await syncCaptainFolders(
      { bb: s.host.bb, store, registry, captainsDir: s.host.captainsDir },
      registry.get(s.captainId)!,
      { hostId: SERVER_HOST },
    );
    expect(warnings).toEqual(["repo folders not synced: projects.list timed out"]);
    expect(s.folders()).toEqual([join(s.host.storageRoot, s.captainId)]);
  });

  test("a Captain in the shared project keeps its home on new and repo add, and gets no folders", async () => {
    const host = await captainHost();
    const captainId = await legacyCaptain(host);
    const creates = host.harness.inspection.sdk.callsTo("projects.create").length;

    const rerun = await host.runCli(["new", "--name", "Plugins", "--repo", "bb-plugins", "--json"]);
    expect(json(rerun.stdout).results[0]).toMatchObject({
      id: captainId,
      state: "exists",
      homeProjectId: "proj_captains",
    });
    expect(host.harness.inspection.sdk.callsTo("projects.create")).toHaveLength(creates);

    const added = await host.runCli(["repo", "add", "rampage"], { threadId: captainId });
    expect(added.exitCode).toBe(0);
    expect(added.stderr).toContain("lives in the shared Captains project");
    expect(added.stderr).toContain("until bb can move a thread between projects");
    expect(host.projectFolders.size).toBe(0);
    // The repo is recorded all the same, and its routines stay in the shared project.
    expect(host.server.store.captain(captainId)?.repos.map((r) => r.bbProjectId)).toContain(
      "proj_rampage",
    );
    const routine = host.server.store.routinesOf(captainId)[0];
    expect(host.automations.rows.get(routine?.automationId ?? "")?.projectId).toBe("proj_captains");
  });
});

// Folder fixes from review round 2 (BBP-292), numbered as the review numbers them.
describe("repo folders: moved checkouts, parallel removes, deleted sources", () => {
  test("4: a moved checkout whose old folder is not removed is not added; repo remove leaves neither", async () => {
    const s = await twoRepoSession();
    const moved = s.moveRampage();
    s.host.sdkFailing.add("folders.remove");
    const resync = await s.run(["new", "--name", "Plugins", "--repo", "rampage"]);
    expect(resync.stderr).toContain(`${moved} is not added until it is`);
    expect(s.folders()).not.toContain(moved);
    s.host.sdkFailing.clear();

    expect((await s.removeRampage()).exitCode).toBe(0);
    expect(s.folders()).not.toContain(moved);
    expect(s.folders()).not.toContain(s.rampage);
  });

  test("8: two repo removes at once run one after the other; the last repo stays", async () => {
    const s = await twoRepoSession();
    const results = await Promise.all(
      ["proj_plugins", "proj_rampage"].map((project) => s.as(["repo", "remove", project])),
    );
    expect(results.map((each) => each.exitCode).sort()).toEqual([0, 1]);
    expect(results.map((each) => each.stderr).join("")).toContain("this Captain's only repo");
    expect(s.host.server.store.captain(s.captainId)?.repos).toHaveLength(1);
    expect(s.host.server.registry.get(s.captainId)?.repos).toHaveLength(1);
  });

  test("14: a folder whose source bb deleted counts as removed", async () => {
    const s = await twoRepoSession();
    s.host.goneSources.add(s.rampageFolder()!.sourceId!);
    expectOk(await s.removeRampage());
    expect(s.rampageFolder()).toBeNull();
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
        setRepoFolder: (_c: string, _p: string, folder: unknown) => void recorded.push(folder),
      },
      registry: { driveDir: () => "/drive" },
      captainsDir: "/Captains",
    } as unknown as ProjectDeps;
    expect(
      await syncCaptainFolders(
        deps,
        { threadId: "thr_a", homeProjectId: "proj_a", ownProject: true, repos: [] },
        { hostId: "host_a" },
      ),
    ).toEqual(["folders not added: this bb has no project folders (bb 0.51 or later adds them)"]);
    expect(recorded).toEqual([]);
  });
});
