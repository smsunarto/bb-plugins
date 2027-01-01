import { run } from "../../test/run.ts";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { syncCaptainFolders, type ProjectDeps } from "./captain-project.ts";
import {
  captainSession,
  expectCliOk,
  giveOwnProject,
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

describe("a Captain still in a project of its own", () => {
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
