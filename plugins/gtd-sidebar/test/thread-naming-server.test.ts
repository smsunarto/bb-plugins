import assert from "node:assert/strict";
import { describe, onTestFinished, test } from "vite-plus/test";
import { defineCli } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { registerThreadNaming } from "../thread-naming-server.ts";

const THREAD_ID = "thr_target";
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(options: { enabled?: boolean; projectRules?: string; title?: string } = {}) {
  const updates: { threadId: string; title: string }[] = [];
  let fileReads = 0;
  // The thread's latest user request, as bb records it.
  let latestRequestSeq = 1;
  const thread = makeThreadResponse({
    id: THREAD_ID,
    projectId: "proj_1",
    environmentId: "env_1",
    title: options.title ?? "Fix login",
    status: "active",
  });
  const host = createFakePluginHost({
    pluginId: "gtd-sidebar",
    agentSkillIds: ["configure-gtd-naming"],
    settings: { automaticallyNameThreads: options.enabled ?? true },
    sdk: {
      subscribe: () => () => {},
      environments: {
        get: async () => ({ id: "env_1", hostId: "host_1", status: "ready", path: "/workspace" }),
      },
      files: {
        read: async () => {
          fileReads += 1;
          if (options.projectRules === undefined) {
            throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
          }
          return {
            content: options.projectRules,
            contentEncoding: "utf8",
            modifiedAtMs: 1,
            sha256: "abc",
            sizeBytes: options.projectRules.length,
          };
        },
      },
      threads: {
        get: async () => thread,
        events: {
          list: async (args) => {
            const { order } = args as { order?: string };
            if (order !== "desc") return [];
            return [{ seq: latestRequestSeq, type: "client/turn/requested", data: {} }] as never;
          },
        },
        update: async (args) => {
          const { threadId, title } = args as { threadId: string; title: string };
          updates.push({ threadId, title });
          thread.title = title;
          return thread;
        },
      },
    },
  });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => host.harness.lifecycle.dispose());
  const settings = host.bb.settings.define({
    automaticallyNameThreads: {
      type: "boolean",
      label: "Automatically name threads",
      description: "test",
      default: false,
    },
  });
  const { renameCommand } = registerThreadNaming(host.bb, {
    settings,
    tools: [],
  });
  host.bb.cli.register(
    defineCli({ name: "gtd-sidebar", summary: "test", commands: { rename: renameCommand } }),
  );
  const configure = (overrides: Parameters<typeof makePluginAgentConfigurationContext>[0] = {}) =>
    host.harness.resolveAgentConfiguration(
      makePluginAgentConfigurationContext({
        thread: { id: THREAD_ID, parentThreadId: null },
        project: { id: "proj_1" },
        environment: { id: "env_1" },
        ...overrides,
      }),
    );
  const turn = {
    /** The user sends a request: a new turn starts running. */
    start() {
      latestRequestSeq += 10;
      thread.status = "active";
    },
    /** The turn completes and the thread goes idle. */
    end() {
      thread.status = "idle";
    },
  };
  const rename = (title: string, threadId?: string) =>
    host.harness.runCli(["rename", "--title", title, ...(threadId ? [threadId] : [])], {
      threadId: THREAD_ID,
    } as never);
  return { host, updates, configure, turn, rename, fileReads: () => fileReads };
}

describe("agent rename instructions", () => {
  test("say so when the project has no extra rules", async () => {
    const { configure } = setup();
    await flush();
    await configure();
    await flush();
    assert.match((await configure()).instructions ?? "", /no extra title rules/u);
  });
});

describe("agent rename guard", () => {
  test("releases the slot when a title is rejected, so the agent can fix it", async () => {
    const { updates, rename } = setup();
    assert.notEqual((await rename("🛠️ [API]")).exitCode, 0);
    assert.equal((await rename("[API] Add CSV export")).exitCode, 0);
    assert.deepEqual(updates, [{ threadId: THREAD_ID, title: "[API] Add CSV export" }]);
  });

  // BBP-24 review: a cold session's rules printout must not reopen a second rename.
  test("allows one rename per request even when the session started before the rules loaded", async () => {
    const { configure, updates, rename } = setup({ projectRules: "Prefix titles with [API]." });
    await flush();
    const cold = await configure();
    assert.match(cold.instructions ?? "", /not loaded when this session started/u);
    const first = await rename("[API] Original task title");
    assert.match(first.stdout, /Prefix titles with \[API\]\./u);
    const second = await rename("Consolidate agent memories");
    assert.equal(second.exitCode, 0, second.stderr);
    assert.match(second.stdout, /already renamed/u);
    assert.deepEqual(
      updates.map((update) => update.title),
      ["[API] Original task title"],
    );
  });

  test("leaves renames of another thread unguarded and requires --title", async () => {
    const { updates, turn, host, rename } = setup();
    turn.end();
    const child = await rename("Add CSV export", "thr_child");
    assert.equal(child.exitCode, 0, child.stderr);
    assert.deepEqual(updates, [{ threadId: "thr_child", title: "Add CSV export" }]);
    const missingTitle = await host.harness.runCli(["rename"], { threadId: THREAD_ID } as never);
    assert.equal(missingTitle.exitCode, 2);
    assert.match(missingTitle.stderr, /Pass the new title with --title/u);
  });
});
