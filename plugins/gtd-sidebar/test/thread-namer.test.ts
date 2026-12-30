import assert from "node:assert/strict";
import { describe, onTestFinished, test } from "vite-plus/test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { createThreadNamer, loadProjectTitleInstructions } from "../thread-namer.ts";

const THREAD_ID = "thr_target";

function createHost(
  options: {
    title?: string | null;
    environmentPath?: string | null;
    environmentStatus?: "ready" | "provisioning";
    projectInstructionEncoding?: "base64" | "utf8";
    projectInstructions?: string;
  } = {},
) {
  const updates: Array<{ threadId: string; title: string }> = [];
  const thread = makeThreadResponse({
    id: THREAD_ID,
    projectId: "proj_1",
    environmentId: "env_1",
    providerId: "claude",
    title: options.title ?? null,
  });
  const host = createFakePluginHost({
    pluginId: "gtd-sidebar",
    sdk: {
      environments: {
        get: async () => ({
          id: "env_1",
          hostId: "host_1",
          status: options.environmentStatus ?? "ready",
          path: options.environmentPath === undefined ? "/workspace" : options.environmentPath,
        }),
      },
      files: {
        read: async () => {
          if (options.projectInstructions === undefined) {
            throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
          }
          return {
            content: options.projectInstructions,
            contentEncoding: options.projectInstructionEncoding ?? "utf8",
            modifiedAtMs: 1,
            sha256: "abc",
            sizeBytes: options.projectInstructions.length,
          };
        },
      },
      threads: {
        get: async () => thread,
        update: async (args) => {
          const { threadId, title } = args as { threadId: string; title: string };
          updates.push({ threadId, title });
          thread.title = title;
          return thread;
        },
      },
    },
  });
  onTestFinished(() => host.harness.lifecycle.dispose());
  return { host, updates, namer: createThreadNamer(host.bb) };
}

describe("createThreadNamer", () => {
  test("sanitizes and updates the thread title", async () => {
    const { namer, updates } = createHost({ title: "Old title" });
    const result = await namer.renameThread(THREAD_ID, "  Fix login flow  ");
    assert.deepEqual(result, {
      ok: true,
      previousTitle: "Old title",
      title: "Fix login flow",
      projectId: "proj_1",
      environmentId: "env_1",
    });
    assert.deepEqual(updates, [{ threadId: THREAD_ID, title: "Fix login flow" }]);
  });

  test("rejects titles with no letters or digits", async () => {
    const { namer, updates } = createHost();
    const result = await namer.renameThread(THREAD_ID, "🛠️ [API]");
    assert.equal(result.ok, false);
    assert.deepEqual(updates, []);
  });
});

describe("loadProjectTitleInstructions", () => {
  test("returns null while provisioning, empty string when missing, and normalized text when present", async () => {
    const provisioning = createHost({ environmentStatus: "provisioning" });
    assert.equal(await loadProjectTitleInstructions(provisioning.host.bb, "env_1"), null);

    const missing = createHost();
    assert.equal(await loadProjectTitleInstructions(missing.host.bb, "env_1"), "");

    const present = createHost({ projectInstructions: "  Prefix with [API].  " });
    assert.equal(
      await loadProjectTitleInstructions(present.host.bb, "env_1"),
      "Prefix with [API].",
    );
  });
});
