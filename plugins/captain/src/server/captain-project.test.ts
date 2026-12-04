import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { captainSlug, syncCaptainFolders, type ProjectDeps } from "./captain-project.ts";
import {
  captainHost,
  MAC_HOST,
  newCaptain,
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
    expect(added.stderr).toContain("until bb can move a thread between projects");
    expect(host.projectFolders.size).toBe(0);
    // The repo is recorded all the same, and its routines stay in the shared project.
    expect(host.server.store.captain(captainId)?.repos.map((repo) => repo.bbProjectId)).toContain(
      "proj_rampage",
    );
    const routine = host.server.store.routinesOf(captainId)[0];
    expect(host.automations.rows.get(routine?.automationId ?? "")?.projectId).toBe("proj_captains");
  });
});

// Folder fixes from review round 2 (BBP-292), numbered as the review numbers them.
describe("repo folders: moved checkouts, parallel removes, deleted sources", () => {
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
