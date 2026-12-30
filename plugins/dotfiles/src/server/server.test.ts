import { onTestFinished, test } from "vite-plus/test";
import assert from "node:assert/strict";
import { createFakePluginHost, makeHostResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server.ts";

const machines = {
  host_server: makeHostResponse({ id: "host_server", name: "linux-builder", status: "connected" }),
  host_mac: makeHostResponse({ id: "host_mac", name: "Local Mac", status: "connected" }),
};

const checkouts: Record<string, string> = {
  host_server: "/home/codex/git/dotfiles",
  host_mac: "/Users/example/git/dotfiles",
};

/**
 * The plugin over a fake bb whose host entry answers from `checkouts`. A
 * machine in `missing` has no repo at the configured path.
 */
async function load(missing: readonly string[] = []) {
  const host = createFakePluginHost({
    pluginId: "dotfiles",
    sdk: {
      system: { config: async () => ({ primaryHostId: "host_server" }) },
      hosts: {
        get: async ({ hostId }: { hostId: string }) => ({
          ...machines[hostId as keyof typeof machines],
          connectMachineId: null,
        }),
      },
      files: {
        read: async () => ({ contentEncoding: "utf8", content: "working", sha256: "before" }),
        write: async () => ({ outcome: "written", sha256: "after" }),
      },
      threads: {
        get: async ({ threadId }: { threadId: string }) => ({
          id: threadId,
          environment: { hostId: "host_mac" },
        }),
      },
    },
    experimental_callHostRpc: async ({ method, hostId }) => {
      if (method === "readHead") return { content: "head" };
      if (method === "run") return { exitCode: 0, output: `ran on ${hostId}\n` };
      if (missing.includes(hostId)) return { repo: "missing", repoPath: checkouts[hostId] };
      if (method === "resolve") return { repo: "found", repoPath: checkouts[hostId], skills: [] };
      return {
        repo: "found",
        repoPath: checkouts[hostId],
        branch: "main",
        entries: [],
        skills: [],
        missingPaths: [],
      };
    },
  });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => host.harness.lifecycle.dispose());
  await plugin(host.bb);
  return host.harness;
}

test("a command against a missing repo exits 1 with the repo path and machine on stderr", async () => {
  const harness = await load(["host_server"]);
  assert.deepEqual(await harness.runCli(["status"]), {
    exitCode: 1,
    stdout: "",
    stderr: "dotfiles repo not found at /home/codex/git/dotfiles on linux-builder\n",
  });
});

test("an agent's command acts on its thread's machine and says so", async () => {
  const harness = await load();

  assert.deepEqual(await harness.runCli(["render"], { threadId: "thread-1" }), {
    exitCode: 0,
    stdout: "ran on host_mac\n",
    stderr: "host: Local Mac · repo: /Users/example/git/dotfiles\n",
  });
  assert.deepEqual(
    harness.experimental_hostRpcCalls.map(({ method, hostId, input }) => [method, hostId, input]),
    [
      ["resolve", "host_mac", { repoPath: "~/git/dotfiles" }],
      ["run", "host_mac", { repoPath: "~/git/dotfiles", command: "mise run render" }],
    ],
  );
});

test("a command outside a thread acts on the panel's machine", async () => {
  const harness = await load();

  assert.deepEqual(await harness.runCli(["render"]), {
    exitCode: 0,
    stdout: "ran on host_server\n",
    stderr: "host: linux-builder · repo: /home/codex/git/dotfiles\n",
  });
});

test("file RPCs and cat skip repository inspection, and only the editor reads HEAD", async () => {
  const harness = await load();
  const file = { hostId: "host_mac", path: "mise.toml" };
  assert.deepEqual(await harness.behavior.callRpc("readFile", file), {
    content: "working",
    sha256: "before",
    headContent: "head",
  });
  assert.deepEqual(
    await harness.behavior.callRpc("saveFile", {
      ...file,
      content: "draft",
      expectedSha256: "before",
    }),
    { outcome: "written", sha256: "after", renderHint: false },
  );
  assert.deepEqual(await harness.behavior.runCli(["cat", file.path], { threadId: "thread-1" }), {
    exitCode: 0,
    stdout: "working",
    stderr: "host: Local Mac · repo: /Users/example/git/dotfiles\n",
  });
  const resolution = ["resolve", "host_mac", { repoPath: "~/git/dotfiles", filePath: file.path }];
  assert.deepEqual(
    harness.experimental_hostRpcCalls.map(({ method, hostId, input }) => [method, hostId, input]),
    [
      resolution,
      ["readHead", "host_mac", { repoPath: checkouts.host_mac, path: file.path }],
      resolution,
      resolution,
    ],
  );
  assert.deepEqual(harness.inspection.sdk.callsTo("files.write"), [
    [
      {
        hostId: "host_mac",
        rootPath: checkouts.host_mac,
        path: "/Users/example/git/dotfiles/mise.toml",
        content: "draft",
        expectedSha256: "before",
      },
    ],
  ]);
});
