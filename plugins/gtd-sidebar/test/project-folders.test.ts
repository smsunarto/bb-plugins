// Which project folder the server offers and opens, and what a machine does with it.
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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

  it("counts bb's primary host as the user's machine while the setting is empty", async () => {
    await withServer({ localMachineId: "" }, async ({ harness }) => {
      const { folders } = (await harness.behavior.callRpc("listProjectFolders", {})) as {
        folders: { path: string; opensIn: string | null }[];
      };
      assert.deepEqual(
        folders.map((folder) => [folder.path, folder.opensIn]),
        [
          ["/pc/both", "other"],
          ["/pc/remote", "other"],
        ],
      );
    });
  });

  it("prefers the default one of several folders on the user's machine", async () => {
    const projects = [
      {
        id: "several",
        sources: [source("mac", "/mac/old"), source("mac", "/mac/main", true), source("pc", "/pc")],
      },
    ];
    await withServer({ projects }, async ({ harness }) => {
      assert.deepEqual(await harness.behavior.callRpc("listProjectFolders", {}), {
        folders: [
          { projectId: "several", path: "/mac/main", machine: "Laptop", opensIn: "finder" },
        ],
      });
    });
  });

  it("offers no opening on a Windows machine, and refuses it", async () => {
    const hosts = [{ ...MAC, os: os("windows") }, PC];
    await withServer({ hosts }, async ({ harness }) => {
      const { folders } = (await harness.behavior.callRpc("listProjectFolders", {})) as {
        folders: { opensIn: string | null }[];
      };
      assert.equal(folders[0]!.opensIn, null);
      assert.deepEqual(await harness.behavior.callRpc("openProjectFolder", { projectId: "both" }), {
        failure: "This project’s folder can’t be opened on your machine.",
      });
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

  it("opens on the user's machine with bb's own path", async () => {
    await withServer({}, async ({ harness }) => {
      assert.deepEqual(await harness.behavior.callRpc("openProjectFolder", { projectId: "both" }), {
        failure: null,
      });
      const calls = harness.inspection.experimental_hostRpcCalls;
      assert.deepEqual(
        calls.map(({ method, hostId, input }) => ({ method, hostId, input })),
        [{ method: "openFolder", hostId: "mac", input: { path: "/mac/both" } }],
      );
    });
  });

  it("refuses a path from the app, and any project without a folder on that machine", async () => {
    await withServer({}, async ({ harness }) => {
      await assert.rejects(
        harness.behavior.callRpc("openProjectFolder", { projectId: "both", path: "/etc" }),
      );
      for (const projectId of ["remote", "bare", "orphan", "unknown"]) {
        assert.deepEqual(await harness.behavior.callRpc("openProjectFolder", { projectId }), {
          failure: "This project’s folder can’t be opened on your machine.",
        });
      }
      assert.deepEqual(harness.inspection.experimental_hostRpcCalls, []);
    });
  });

  it("says that the machine is offline without calling it", async () => {
    const hosts = [{ ...MAC, status: "disconnected" }, PC];
    await withServer({ hosts }, async ({ harness }) => {
      assert.deepEqual(await harness.behavior.callRpc("openProjectFolder", { projectId: "both" }), {
        failure: "Laptop is offline.",
      });
      assert.deepEqual(harness.inspection.experimental_hostRpcCalls, []);
    });
  });

  it.each([
    ["missing", "The project’s folder is gone from Laptop."],
    ["noDesktop", "Laptop has no desktop to show the folder on."],
    ["failed", "Couldn’t open the folder on Laptop."],
  ])("says why when the machine answers %s", async (result, reason) => {
    await withServer({ answer: () => ({ result }) }, async ({ harness }) => {
      assert.deepEqual(await harness.behavior.callRpc("openProjectFolder", { projectId: "both" }), {
        failure: reason,
      });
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

  it("passes the path as one argument, with no shell", async () => {
    assert.equal(await openFolder(folder, desktop("works")), "opened");
    assert.equal(await readFile(log, "utf8"), `1|${folder}`);
  });

  it("counts a file manager that stays in the foreground as opened", async () => {
    assert.equal(await openFolder(folder, desktop("stays")), "opened");
  });

  it("reports a refusal, a missing program, a gone folder, a file and a relative path", async () => {
    assert.equal(await openFolder(folder, desktop("refuses")), "failed");
    const none = { platform: "linux" as const, env: { PATH: root, DISPLAY: ":9" } };
    assert.equal(await openFolder(folder, none), "failed");
    assert.equal(await openFolder(path.join(root, "gone"), desktop("works")), "missing");
    assert.equal(await openFolder(path.join(root, "file"), desktop("works")), "missing");
    assert.equal(await openFolder("gone", desktop("works")), "failed");
  });

  it("refuses a path with a line break, which xdg-open can read as a URL", async () => {
    const broken = path.join(root, "a\nhttps:");
    await mkdir(broken);
    await rm(log, { force: true });
    assert.equal(await openFolder(broken, desktop("works")), "failed");
    await assert.rejects(readFile(log, "utf8"), { code: "ENOENT" });
  });

  it("does not claim a folder opened on a Linux machine without a desktop", async () => {
    const { env, platform } = desktop("works");
    const headless = { PATH: env.PATH, OPEN_LOG: env.OPEN_LOG };
    assert.equal(await openFolder(folder, { platform, env: headless }), "noDesktop");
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
