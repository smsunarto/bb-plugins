// Which project folder the server offers and opens, and what a machine does with it.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, it } from "vite-plus/test";
import { makeHostResponse } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "../host.ts";
import { openCommand, openFolder } from "../lib/open-folder.ts";
import { withGtdPlugin, type GtdPluginHost } from "./helpers.ts";

const os = (family: "macos" | "linux" | "windows") => ({
  family,
  id: null,
  idLike: [],
  name: null,
  version: null,
});
const MAC = makeHostResponse({ id: "mac", name: "Laptop", status: "connected", os: os("macos") });
const PC = makeHostResponse({ id: "pc", name: "Dev PC", status: "connected", os: os("linux") });
const source = (hostId: string, folder: string, isDefault = false) => ({
  id: `src_${hostId}`,
  type: "local_path",
  hostId,
  path: folder,
  isDefault,
});
const PROJECTS = [
  { id: "both", sources: [source("pc", "/pc/both", true), source("mac", "/mac/both")] },
  { id: "remote", sources: [source("pc", "/pc/remote", true)] },
  { id: "bare", sources: [] },
  { id: "orphan", sources: [source("removed", "/removed/orphan", true)] },
];

interface Setup {
  localMachineId?: string;
  hosts?: unknown[];
  projects?: unknown[];
  answer?: () => unknown;
}

function withServer(
  {
    localMachineId = "mac",
    hosts = [MAC, PC],
    projects = PROJECTS,
    answer = () => ({ result: "opened" }),
  }: Setup,
  run: (host: GtdPluginHost) => Promise<void>,
) {
  return withGtdPlugin(
    {
      settings: { localMachineId },
      experimental_hostEntry: true,
      experimental_callHostRpc: answer,
      sdk: {
        projects: { list: async () => projects },
        hosts: { list: async () => hosts },
        system: { config: async () => ({ primaryHostId: "pc" }) },
      },
    } as never,
    run,
  );
}

describe("a project's folder on the server", () => {
  it("is the one on the user's machine, else the default one, which can't be opened", async () => {
    await withServer({}, async ({ harness }) => {
      assert.deepEqual(await harness.behavior.callRpc("listProjectFolders", {}), {
        folders: [
          { projectId: "both", path: "/mac/both", machine: "Laptop", opensIn: "finder" },
          { projectId: "remote", path: "/pc/remote", machine: "Dev PC", opensIn: null },
        ],
      });
      // Reading the folders asks no machine anything.
      assert.deepEqual(harness.inspection.experimental_hostRpcCalls, []);
    });
  });

  it("reads the folders again when Local machine changes, and for no other setting", async () => {
    await withServer({}, async ({ harness }) => {
      const invalidations = () =>
        harness.inspection.experimental_rpcInvalidations.filter((entry) =>
          JSON.stringify(entry).includes("projectFolders"),
        ).length;
      await harness.behavior.setSettings({ mobileHaptics: true });
      assert.equal(invalidations(), 0);
      await harness.behavior.setSettings({ localMachineId: "pc" });
      assert.equal(invalidations(), 1);
    });
  });

  it("says that it failed when the machine never answers, and works on the next try", async () => {
    let asked = 0;
    const answer = () => {
      asked += 1;
      if (asked === 1) throw new Error("timed out");
      return { result: "opened" };
    };
    await withServer({ answer }, async ({ harness }) => {
      const open = () => harness.behavior.callRpc("openProjectFolder", { projectId: "both" });
      assert.deepEqual(await open(), {
        failure: "Couldn’t open the folder on Laptop.",
      });
      assert.deepEqual(await open(), { failure: null });
    });
  });
});

describe("opening a folder on a machine", () => {
  let root: string;
  let folder: string;
  let log: string;
  /** A Linux desktop whose xdg-open is a script. */
  const desktop = (bin: string) => ({
    platform: "linux" as const,
    env: { PATH: `${path.join(root, bin)}:/usr/bin:/bin`, DISPLAY: ":9", OPEN_LOG: log },
  });

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "gtd-open-folder-"));
    // A shell would run the substitution and split the name.
    folder = path.join(root, "my $(touch pwned) project; ls");
    log = path.join(root, "log");
    await mkdir(folder);
    await writeFile(path.join(root, "file"), "");
    for (const [bin, script] of [
      ["works", 'printf "%s|%s" "$#" "$1" > "$OPEN_LOG"'],
      ["refuses", "exit 4"],
      ["stays", "exec sleep 4"],
    ] as const) {
      await mkdir(path.join(root, bin));
      const file = path.join(root, bin, "xdg-open");
      await writeFile(file, `#!/bin/sh\n${script}\n`);
      await chmod(file, 0o755);
    }
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("reports a refusal, a missing program, a gone folder, a file and a relative path", async () => {
    assert.equal(await openFolder(folder, desktop("refuses")), "failed");
    const none = { platform: "linux" as const, env: { PATH: root, DISPLAY: ":9" } };
    assert.equal(await openFolder(folder, none), "failed");
    assert.equal(await openFolder(path.join(root, "gone"), desktop("works")), "missing");
    assert.equal(await openFolder(path.join(root, "file"), desktop("works")), "missing");
    assert.equal(await openFolder("gone", desktop("works")), "failed");
  });

  it("names Finder on a Mac, whatever app opens folders there", () => {
    assert.deepEqual(openCommand("darwin", "/a b.app"), ["open", "-a", "Finder", "/a b.app"]);
    assert.deepEqual(openCommand("linux", "/a b"), ["xdg-open", "/a b"]);
  });

  it("answers through the host entry", async () => {
    const machine = experimental_createHostEntryHarness(hostEntry);
    assert.deepEqual(await machine.experimental_call("openFolder", { path: `${root}/gone` }), {
      result: "missing",
    });
    await machine.experimental_dispose();
  });
});
