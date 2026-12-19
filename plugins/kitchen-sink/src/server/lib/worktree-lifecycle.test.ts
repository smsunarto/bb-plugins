import { beforeEach, expect, onTestFinished, test } from "bun:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { migrateStorage } from "./storage-migrations.ts";
import { clearT3JsonCache } from "./t3-json.ts";
import { createWorktreeLifecycle } from "./worktree-lifecycle.ts";
import { createWorktreeLifecycleStore } from "./worktree-lifecycle-store.ts";
import { projectScriptsKey, type ProjectScript } from "../../shared/thread-details.ts";

beforeEach(() => {
  clearT3JsonCache();
});

interface FakeTerminal {
  id: string;
  title: string;
  scope: unknown;
  command: string | undefined;
  status: "running" | "exited";
  exitCode: number | null;
  closed: boolean;
}

function makeHarness(args: {
  scripts?: ProjectScript[];
  t3Json?: string;
  environments: Record<
    string,
    {
      id: string;
      hostId: string;
      path: string | null;
      isWorktree: boolean;
      status: "ready" | "creating" | "provisioning" | "destroyed" | "error";
      workspaceProvisionType?: "managed-worktree" | "personal" | "unmanaged" | null;
    }
  >;
  projectSources?: Array<{ hostId: string; path: string; isDefault: boolean }>;
  onTerminalCreate?: (terminal: FakeTerminal, args: unknown) => void | Promise<void>;
  failEnvironmentScopeTerminal?: boolean;
}) {
  const { bb: rawBb, harness } = createFakePluginHost({ pluginId: "kitchen-sink" });
  onTestFinished(() => harness.lifecycle.dispose());
  migrateStorage(rawBb);

  const terminals = new Map<string, FakeTerminal>();
  const createdLog: Array<{ scope: unknown; title?: string; command?: string; id: string }> = [];
  const closedIds: string[] = [];
  let seq = 0;

  const fakeSdk = {
    environments: {
      get: async ({ environmentId }: { environmentId: string }) => {
        const env = args.environments[environmentId];
        if (!env) throw new Error(`missing env ${environmentId}`);
        return {
          ...env,
          workspaceProvisionType:
            env.workspaceProvisionType ?? (env.isWorktree ? "managed-worktree" : "unmanaged"),
        };
      },
    },
    projects: {
      get: async ({ projectId }: { projectId: string }) => ({
        id: projectId,
        sources: args.projectSources ?? [{ hostId: "host_1", path: "/repo/main", isDefault: true }],
      }),
    },
    files: {
      read: async () => {
        if (args.t3Json === undefined) {
          throw Object.assign(new Error("not found"), { status: 404 });
        }
        return {
          content: args.t3Json,
          contentEncoding: "utf8" as const,
          path: "/t3.json",
          sha256: "hash",
          sizeBytes: args.t3Json.length,
        };
      },
    },
    terminals: {
      create: async (input: {
        scope: {
          kind: string;
          threadId?: string;
          environmentId?: string;
          hostId?: string;
          cwd?: string;
        };
        title?: string;
        start?: { mode: string; command?: string };
      }) => {
        if (args.failEnvironmentScopeTerminal && input.scope.kind === "environment") {
          throw new Error("environment is retiring");
        }
        seq += 1;
        const id = `term_${seq}`;
        const term: FakeTerminal = {
          id,
          title: input.title ?? "",
          scope: input.scope,
          command: input.start?.command,
          status: "running",
          exitCode: null,
          closed: false,
        };
        terminals.set(id, term);
        createdLog.push({ id, scope: input.scope, title: input.title, command: term.command });
        await args.onTerminalCreate?.(term, input);
        return term;
      },
      get: async ({ terminalId }: { terminalId: string }) => {
        const term = terminals.get(terminalId);
        if (!term) throw new Error("missing terminal");
        return term;
      },
      list: async () => ({
        sessions: [...terminals.values()].filter((term) => !term.closed),
      }),
      close: async ({ terminalId }: { terminalId: string }) => {
        closedIds.push(terminalId);
        const term = terminals.get(terminalId);
        if (term) {
          term.closed = true;
          term.status = "exited";
        }
        return term;
      },
    },
  };

  const bb = Object.create(rawBb, {
    sdk: { value: fakeSdk, enumerable: true, configurable: true },
  }) as BbPluginApi;

  const ready = (async () => {
    if (args.scripts && args.scripts.length > 0) {
      await bb.storage.kv.set(projectScriptsKey("proj_1"), args.scripts);
    }
  })();

  return { bb, ready, terminals, createdLog, closedIds };
}

test("runs runOnWorktreeCreate once per worktree path and deduplicates across replays and restarts", async () => {
  const { bb, ready, createdLog } = makeHarness({
    scripts: [
      { id: "setup", name: "Setup", command: "bun install", runOnWorktreeCreate: true },
      { id: "manual", name: "Manual", command: "echo hi" },
    ],
    environments: {
      env_wt: {
        id: "env_wt",
        hostId: "host_1",
        path: "/worktrees/wt-1/",
        isWorktree: true,
        status: "ready",
      },
      env_main: {
        id: "env_main",
        hostId: "host_1",
        path: "/repo/main",
        isWorktree: false,
        status: "ready",
      },
    },
  });
  await ready;

  const lifecycle = createWorktreeLifecycle(bb, { pollIntervalMs: 5, provisionPollMs: 5 });
  onTestFinished(() => lifecycle.dispose());

  // Main checkout does NOT run worktree create hooks.
  await lifecycle.handleThreadCreated({
    id: "thr_main",
    projectId: "proj_1",
    environmentId: "env_main",
  });
  expect(createdLog).toHaveLength(0);

  // First creation on worktree runs setup hook.
  await lifecycle.handleThreadCreated({
    id: "thr_wt",
    projectId: "proj_1",
    environmentId: "env_wt",
  });
  expect(createdLog).toHaveLength(1);
  expect(createdLog[0]?.command).toBe("bun install");

  // Replayed event and a fresh controller (simulating server restart) do NOT double-run.
  await lifecycle.handleThreadCreated({
    id: "thr_wt",
    projectId: "proj_1",
    environmentId: "env_wt",
  });
  const restarted = createWorktreeLifecycle(bb, { pollIntervalMs: 5, provisionPollMs: 5 });
  onTestFinished(() => restarted.dispose());
  await restarted.handleThreadCreated({
    id: "thr_wt_2",
    projectId: "proj_1",
    environmentId: "env_wt",
  });
  expect(createdLog).toHaveLength(1);
});

test("waits for async:false create hooks before running subsequent create hooks", async () => {
  const order: string[] = [];
  const { bb, ready } = makeHarness({
    scripts: [
      {
        id: "first",
        name: "Install",
        command: "bun install",
        runOnWorktreeCreate: true,
        async: false,
      },
      { id: "second", name: "Dev", command: "bun dev", runOnWorktreeCreate: true },
    ],
    environments: {
      env_wt: {
        id: "env_wt",
        hostId: "host_1",
        path: "/worktrees/wt-sync",
        isWorktree: true,
        status: "ready",
      },
    },
    onTerminalCreate: (term) => {
      order.push(`start:${term.title}`);
      if (term.title === "Install") {
        setTimeout(() => {
          order.push("exit:Install");
          term.status = "exited";
          term.exitCode = 0;
        }, 25);
      }
    },
  });
  await ready;

  const lifecycle = createWorktreeLifecycle(bb, { pollIntervalMs: 5, scriptTimeoutMs: 1_000 });
  onTestFinished(() => lifecycle.dispose());

  await lifecycle.handleThreadCreated({
    id: "thr_sync",
    projectId: "proj_1",
    environmentId: "env_wt",
  });
  expect(order).toEqual(["start:Install", "exit:Install", "start:Dev"]);
});

test("defers create hook when worktree is provisioning and ignores pre-existing threads on thread.active", async () => {
  const envState = {
    id: "env_prov",
    hostId: "host_1",
    path: null as string | null,
    isWorktree: true,
    status: "provisioning" as "provisioning" | "ready",
  };
  const { bb, ready, createdLog } = makeHarness({
    scripts: [{ id: "setup", name: "Setup", command: "bun install", runOnWorktreeCreate: true }],
    environments: {
      env_prov: envState,
      env_old: {
        id: "env_old",
        hostId: "host_1",
        path: "/worktrees/old",
        isWorktree: true,
        status: "ready",
      },
    },
  });
  await ready;

  const lifecycle = createWorktreeLifecycle(bb, { provisionWaitMs: 10, provisionPollMs: 5 });
  onTestFinished(() => lifecycle.dispose());

  // Pre-existing worktree becoming active must NOT trigger runOnWorktreeCreate.
  await lifecycle.handleThreadActive({
    id: "thr_old",
    projectId: "proj_1",
    environmentId: "env_old",
  });
  expect(createdLog).toHaveLength(0);

  // Newly created thread whose worktree is still provisioning waits, then runs on thread.active.
  await lifecycle.handleThreadCreated({
    id: "thr_new",
    projectId: "proj_1",
    environmentId: "env_prov",
  });
  expect(createdLog).toHaveLength(0);

  envState.status = "ready";
  envState.path = "/worktrees/new";
  await lifecycle.handleThreadActive({
    id: "thr_new",
    projectId: "proj_1",
    environmentId: "env_prov",
  });
  expect(createdLog).toHaveLength(1);
});

test("stopOnSettle closes tracked and title-matched terminals; runOnSettle NEVER runs on main checkout", async () => {
  const { bb, ready, createdLog, closedIds } = makeHarness({
    scripts: [
      { id: "dev", name: "Dev Server", command: "bun dev", stopOnSettle: true },
      { id: "cleanup", name: "Cleanup", command: "rm -rf .tmp", runOnSettle: true },
    ],
    environments: {
      env_main: {
        id: "env_main",
        hostId: "host_1",
        path: "/repo/main",
        isWorktree: false,
        status: "ready",
      },
      // Mislabelled isWorktree:true pointing at main project source must STILL be refused.
      env_fake_wt: {
        id: "env_fake_wt",
        hostId: "host_1",
        path: "/repo/main",
        isWorktree: true,
        status: "ready",
      },
    },
  });
  await ready;

  const store = createWorktreeLifecycleStore(bb);
  store.recordTerminal({
    terminalId: "term_tracked",
    threadId: "thr_main",
    scriptId: "dev",
    stopOnSettle: true,
  });

  const lifecycle = createWorktreeLifecycle(bb, { pollIntervalMs: 5 });
  onTestFinished(() => lifecycle.dispose());

  await lifecycle.handleThreadSettled({
    id: "thr_main",
    projectId: "proj_1",
    environmentId: "env_main",
  });
  await lifecycle.handleThreadSettled({
    id: "thr_fake",
    projectId: "proj_1",
    environmentId: "env_fake_wt",
  });
  await lifecycle.waitForIdle();

  expect(closedIds).toContain("term_tracked");
  // Neither main checkout nor fake-worktree pointing at main source ran cleanup!
  expect(createdLog).toHaveLength(0);
});

test("runOnSettle runs strictly sequentially across concurrent worktree archives and falls back to host_path", async () => {
  let concurrent = 0;
  let maxConcurrent = 0;
  const startedWorktrees: string[] = [];

  const { bb, ready, createdLog } = makeHarness({
    scripts: [{ id: "cleanup", name: "Cleanup", command: "echo clean", runOnSettle: true }],
    environments: {
      env_1: {
        id: "env_1",
        hostId: "host_1",
        path: "/worktrees/a",
        isWorktree: true,
        status: "ready",
      },
      env_2: {
        id: "env_2",
        hostId: "host_1",
        path: "/worktrees/b",
        isWorktree: true,
        status: "ready",
      },
    },
    failEnvironmentScopeTerminal: true,
    onTerminalCreate: (term) => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      const scope = term.scope as { cwd?: string };
      startedWorktrees.push(scope.cwd ?? "unknown");
      setTimeout(() => {
        concurrent -= 1;
        term.status = "exited";
        term.exitCode = 0;
      }, 30);
    },
  });
  await ready;

  const lifecycle = createWorktreeLifecycle(bb, { pollIntervalMs: 5, scriptTimeoutMs: 1_000 });
  onTestFinished(() => lifecycle.dispose());

  await Promise.all([
    lifecycle.handleThreadSettled({ id: "thr_1", projectId: "proj_1", environmentId: "env_1" }),
    lifecycle.handleThreadSettled({ id: "thr_2", projectId: "proj_1", environmentId: "env_2" }),
  ]);
  await lifecycle.waitForIdle();

  expect(maxConcurrent).toBe(1);
  expect(startedWorktrees).toEqual(["/worktrees/a", "/worktrees/b"]);
  expect(createdLog).toHaveLength(2);

  // Subsequent delete event for an already-settled worktree does NOT double-run.
  await lifecycle.handleThreadSettled({ id: "thr_1", projectId: "proj_1", environmentId: "env_1" });
  await lifecycle.waitForIdle();
  expect(createdLog).toHaveLength(2);
});
