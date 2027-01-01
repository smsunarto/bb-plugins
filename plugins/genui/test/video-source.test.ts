import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { expect, it, onTestFinished } from "vite-plus/test";
import hostEntry from "../src/host/host";
import plugin from "../src/server/server";
import { videoContract } from "../src/contract/video-host";

it("check_ui validates videos on their own host without a browser session or a file transfer", async () => {
  const base = await mkdtemp(join(tmpdir(), "genui-video-"));
  const workspace = join(base, "repo");
  const storage = join(base, "storage");
  await mkdir(workspace);
  await mkdir(storage);
  await writeFile(join(storage, "demo clip.mp4"), "fixture");
  await writeFile(join(workspace, "demo.webm"), "fixture");
  await mkdir(join(storage, "directory.mp4"));
  await symlink("demo clip.mp4", join(storage, "alias.mp4"));
  await symlink(join(workspace, "demo.webm"), join(storage, "escape.mp4"));

  const daemon = experimental_createHostEntryHarness(hostEntry);
  onTestFinished(() => daemon.experimental_dispose());
  let offline = false;
  const { bb, harness } = createFakePluginHost({
    pluginId: "genui",
    sdk: {
      threads: {
        get: async () => ({ id: "thr_1", environment: { path: workspace, hostId: "checkout" } }),
        storageLocation: async () => ({ storageRootPath: storage, hostId: "artifacts" }),
      },
    },
    experimental_callHostRpc: async ({ hostId, input }) => {
      if (offline && hostId === "artifacts") throw new Error("Storage host offline");
      return daemon.experimental_call("checkVideo", videoContract.checkVideo.input.parse(input));
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  const check = (src: string) =>
    harness.behavior.callAgentTool("check_ui", {
      spec: `Card("Demo", [Video(${JSON.stringify(src)})])`,
    });
  const clip = "$BB_THREAD_STORAGE/demo clip.mp4";
  await expect(check(clip)).resolves.toMatchObject({ isError: false });
  await expect(check("demo.webm")).resolves.toMatchObject({ isError: false });
  expect(harness.inspection.experimental_hostRpcCalls).toMatchObject([
    { hostId: "artifacts", input: { rootPath: storage, file: "demo clip.mp4" } },
    { hostId: "checkout", input: { rootPath: workspace, file: "demo.webm" } },
  ]);
  await expect(check("$BB_THREAD_STORAGE/alias.mp4")).resolves.toMatchObject({ isError: false });
  for (const file of ["missing.mp4", "escape.mp4", "directory.mp4", "../repo/demo.webm"]) {
    await expect(check("$BB_THREAD_STORAGE/" + file)).resolves.toMatchObject({ isError: true });
  }
  offline = true;
  await expect(check(clip)).resolves.toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining("Storage host offline") }],
  });
  await expect(check("demo.webm")).resolves.toMatchObject({ isError: false });
  offline = false;
  await expect(check(clip)).resolves.toMatchObject({ isError: false });
  expect(harness.inspection.sdk.callsTo("files.read")).toHaveLength(0);
});
