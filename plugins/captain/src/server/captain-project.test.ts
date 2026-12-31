import { run } from "../../test/run.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { ensureSharedProject, syncCaptainFolders, type ProjectDeps } from "./captain-project.ts";
import {
  captainHost,
  captainSession,
  expectCliOk,
  expectCliRefused,
  firstResult,
  giveOwnProject,
  MAC_HOST,
  newCaptain,
  SERVER_HOST,
  type CaptainHost,
} from "../../test/test-host.ts";

const PLUGINS_HOME = "proj_cap_plugins";
const folderPaths = (host: CaptainHost, projectId = PLUGINS_HOME) =>
  (host.projectFolders.get(projectId) ?? []).map((folder) => folder.path);
const checkout = (host: CaptainHost, name: string) => join(host.root, "git", name);

async function projectSession(repos = "bb-plugins") {
  const s = await captainSession({ captainArgs: ["--name", "Plugins", "--repo", repos] });
  await giveOwnProject(s.host, s.captainId);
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

describe("new Captains in the shared project", () => {
  const start = (host: CaptainHost, name: string) =>
    host.runCli(["new", "--name", name, "--repo", "bb-plugins", "--json"]);
  const homes = (host: CaptainHost) =>
    host.server.store.liveCaptains().map((c) => [c.homeProjectId, c.ownProject]);

  test("new starts there without folders, and makes the project once", async () => {
    const host = await captainHost();
    expectCliOk(await start(host, "Plugins"));
    expectCliOk(await start(host, "Ops"));
    expect(homes(host)).toEqual([
      ["proj_captains", false],
      ["proj_captains", false],
    ]);
    expect(host.sdkCalls("projects.create")).toEqual([
      {
        name: "Captains",
        source: { type: "local_path", hostId: SERVER_HOST, path: host.captainsDir },
      },
    ]);
    expect(existsSync(host.captainsDir)).toBe(true);
    expect(existsSync(join(host.captainsDir, "plugins"))).toBe(false);
    for (const { threadId } of host.server.store.liveCaptains())
      expect(host.threads.get(threadId)?.projectId).toBe("proj_captains");
    expect(host.projectFolders.size).toBe(0);
  });

  test("two Captains started at once share one project", async () => {
    const host = await captainHost();
    for (const result of await Promise.all(["Ops", "Plugins"].map((name) => start(host, name))))
      expectCliOk(result);
    expect(homes(host)).toEqual([
      ["proj_captains", false],
      ["proj_captains", false],
    ]);
    expect(host.sdkCalls("projects.create")).toHaveLength(1);
  });

  test("the project is found by its folder on the server's machine, not by its name", async () => {
    const host = await captainHost();
    const add = (path: string, id: string, name: string, hostId = SERVER_HOST) =>
      host.createdProjects.set(path, { id, name, hostId });
    add("/elsewhere", "proj_decoy", "Captains");
    add(host.captainsDir, "proj_renamed", "My crew leads");
    expectCliOk(await start(host, "Plugins"));
    expect(homes(host)).toEqual([["proj_renamed", false]]);
    expect(host.sdkCalls("projects.create")).toHaveLength(0);

    const deps = { bb: host.bb, captainsDir: host.captainsDir };
    add(host.captainsDir, "proj_mac", "Captains", MAC_HOST);
    await run(ensureSharedProject(deps, SERVER_HOST));
    expect(host.sdkCalls("projects.create")).toHaveLength(1);
  });

  test("a rerun and repo add keep the Captain there, with no folders and no warning", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host);
    const rerun = await start(host, "Plugins");
    expect(firstResult(rerun)).toMatchObject({
      id: captainId,
      state: "exists",
      homeProjectId: "proj_captains",
    });
    const added = expectCliOk(
      await host.runCli(["repo", "add", "rampage"], { threadId: captainId }),
    );
    expect(added.stderr ?? "").toBe("");
    expect(host.projectFolders.size).toBe(0);
    expect(host.server.store.captain(captainId)?.repos.map((r) => r.bbProjectId)).toEqual([
      "proj_plugins",
      "proj_rampage",
    ]);
    const routine = host.server.store.routinesOf(captainId)[0];
    expect(host.automations.rows.get(routine?.automationId ?? "")?.projectId).toBe("proj_captains");
  });
});

describe("a Captain still in a project of its own", () => {
  test("a rerun of new keeps its project, with the Drive and each repo's checkout as folders", async () => {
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
    const rerun = expectCliOk(await s.run(["new", "--name", "Plugins", "--repo", "bb-plugins"]));
    expect(rerun.stderr ?? "").not.toContain("warning");
    expect(s.host.threads.get(s.captainId)?.projectId).toBe(PLUGINS_HOME);
    expect(s.folders()).toHaveLength(3);
  });

  test("a repo with no checkout on the server's machine is linked with a warning and no folder", async () => {
    const s = await projectSession();
    s.host.projectSources.set("proj_rampage", [{ hostId: MAC_HOST, isDefault: true }]);
    const result = expectCliOk(await s.addRampage());
    expect(result.stderr).toContain("rampage has no checkout on the bb server's machine");
    expect(s.folders()).not.toContain(s.rampage);
  });

  test("repo add adds the repo's folder and repo remove removes it; other folders stay", async () => {
    const s = await projectSession();
    const before = s.folders();
    expectCliOk(await s.addRampage());
    expect(s.folders()).toEqual([...before, s.rampage]);
    // The recorded path is removed even after the checkout moved.
    s.host.projectSources.set("proj_rampage", [{ hostId: MAC_HOST, isDefault: true }]);
    expectCliOk(await s.removeRampage());
    expect(s.folders()).toEqual(before);
  });

  // Finding 6: the record stays until bb confirms the folder is gone.
  test("repo remove keeps the repo and its folder record when the folder removal fails", async () => {
    const s = await twoRepoSession();
    s.host.sdkFailing.add("folders.remove");
    expectCliRefused(await s.removeRampage(), "still a folder of the Captain's project");
    expect(s.rampageFolder()?.path).toBe(s.rampage);
    expect(s.host.server.registry.get(s.captainId)?.repos).toHaveLength(2);

    s.host.sdkFailing.delete("folders.remove");
    const retried = expectCliOk(await s.removeRampage());
    expect(retried.stdout).toContain("removed");
    expect(s.folders()).not.toContain(s.rampage);
  });

  // Finding 12: folders go to the source on the Captain's machine, and removal uses the recorded one.
  test("folders use the project source on the server's machine, even when another is the default", async () => {
    const s = await projectSession();
    s.host.projectSources.set(PLUGINS_HOME, [{ hostId: MAC_HOST, isDefault: true }]);

    expectCliOk(await s.addRampage());
    expect(s.rampageFolder()).toEqual({ path: s.rampage, sourceId: "src_proj_cap_plugins" });
    const sources = (s.host.projectFolders.get(PLUGINS_HOME) ?? []).map((f) => f.sourceId);
    expect(new Set(sources)).toEqual(new Set(["src_proj_cap_plugins"]));

    expectCliOk(await s.removeRampage());
    expect(s.folders()).not.toContain(s.rampage);
  });

  // Finding 13: a moved checkout's old folder is removed before the new one is recorded.
  test("when a repo's checkout moves, sync removes the old folder and records the new one", async () => {
    const s = await twoRepoSession();
    const moved = s.moveRampage();

    expectCliOk(await s.run(["new", "--name", "Plugins", "--repo", "bb-plugins"]));
    expect(s.folders()).toContain(moved);
    expect(s.folders()).not.toContain(s.rampage);
    expect(s.rampageFolder()?.path).toBe(moved);

    expectCliOk(await s.removeRampage());
    expect(s.folders()).not.toContain(moved);
  });

  // Finding 14: a repo already linked still gets its folder.
  test("repo add on a linked repo adds the folder an earlier add left off", async () => {
    const s = await projectSession();
    s.host.sdkFailing.add("folders.add");
    const first = expectCliOk(await s.addRampage());
    expect(first.stderr).toContain("not added");
    expect(s.folders()).not.toContain(s.rampage);

    s.host.sdkFailing.delete("folders.add");
    const again = expectCliOk(await s.addRampage());
    expect(again.stdout).toContain("exists");
    expect(s.folders()).toContain(s.rampage);
    expect(s.rampageFolder()?.path).toBe(s.rampage);
  });

  // Finding 15: bb's folder limit is a 409 too, but not a duplicate.
  test("a project at bb's folder limit warns and records no folder", async () => {
    const s = await projectSession();
    s.host.setFolderLimit(2);
    const added = expectCliOk(await s.addRampage());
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
    expectCliOk(await s.addRampage());
    expect(s.host.sdkCalls("projects.list").length - lists).toBe(1);
    expect(s.host.sdkCalls("projects.get").length - gets).toBe(0);
  });

  test("the Drive folder is added when the project list fails", async () => {
    const s = await projectSession();
    s.host.projectFolders.clear();
    s.host.sdkFailing.add("projects.list");
    const { store, registry } = s.host.server;
    const warnings = await run(
      syncCaptainFolders({ bb: s.host.bb, store, registry }, registry.get(s.captainId)!, {
        hostId: SERVER_HOST,
      }),
    );
    expect(warnings).toEqual(["repo folders not synced: projects.list timed out"]);
    expect(s.folders()).toEqual([join(s.host.storageRoot, s.captainId)]);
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

    expectCliOk(await s.removeRampage());
    expect(s.folders()).not.toContain(moved);
    expect(s.folders()).not.toContain(s.rampage);
  });

  test("8: two repo removes at once run one after the other", async () => {
    const s = await twoRepoSession();
    const results = await Promise.all(
      ["proj_plugins", "proj_rampage"].map((project) => s.as(["repo", "remove", project])),
    );
    expect(results.map((each) => each.exitCode)).toEqual([0, 0]);
    expect(s.host.server.store.captain(s.captainId)?.repos).toEqual([]);
    expect(s.host.server.registry.get(s.captainId)?.repos).toEqual([]);
  });

  test("14: a folder whose source bb deleted counts as removed", async () => {
    const s = await twoRepoSession();
    s.host.goneSources.add(s.rampageFolder()!.sourceId!);
    expectCliOk(await s.removeRampage());
    expect(s.rampageFolder()).toBeNull();
  });
});

describe("project folders on older bb", () => {
  test("without the folder API, sync warns and touches nothing", async () => {
    const recorded: unknown[] = [];
    const deps = {
      bb: { sdk: { projects: { sources: {}, list: async () => [] } } },
      store: {
        repoFolder: () => null,
        setRepoFolder: (_c: string, _p: string, folder: unknown) => void recorded.push(folder),
      },
      registry: { driveDir: () => "/drive" },
    } as unknown as ProjectDeps;
    expect(
      await run(
        syncCaptainFolders(
          deps,
          { threadId: "thr_a", homeProjectId: "proj_a", ownProject: true, repos: [] },
          { hostId: "host_a" },
        ),
      ),
    ).toEqual(["folders not added: this bb has no project folders (bb 0.51 or later adds them)"]);
    expect(recorded).toEqual([]);
  });
});
