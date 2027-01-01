import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vite-plus/test";
import { createStore } from "../api";
import type { Comment, Project, Task } from "../db";
import { displayWidth } from "../shared/text-measure";
import { buildSeedPrompt, registerDelegation } from ".";

interface TestSource {
  hostId: string;
  isDefault: boolean;
}

function bbProject(
  name: string,
  sources: TestSource[],
  kind: "standard" | "personal" = "standard",
) {
  return {
    id: "proj_bb",
    kind,
    name,
    gitRemoteUrl: null,
    createdAt: 0,
    updatedAt: 0,
    sources: sources.map((source) => ({
      id: `src_${source.hostId}`,
      projectId: "proj_bb",
      path: `/src/${name}`,
      type: "local_path" as const,
      createdAt: 0,
      updatedAt: 0,
      ...source,
    })),
  };
}

function hostList(hosts: Record<string, "connected" | "disconnected">) {
  return Object.entries(hosts).map(([id, status]) => ({
    id,
    name: id === "host_mac" ? "Local Mac" : id,
    status,
  }));
}

/** A linked bb project whose default source is on the server's primary host. */
const PRIMARY_HOST_PROJECT_SDK = {
  projects: {
    get: async () => bbProject("Tasks plugin", [{ hostId: "host_primary", isDefault: true }]),
  },
  hosts: { list: async () => hostList({ host_primary: "connected" }) },
  system: { config: async () => ({ primaryHostId: "host_primary" }) },
};

function createTestPreset(
  store: ReturnType<typeof createStore>,
  overrides: Partial<{
    environmentKind: "project-default" | "new-worktree";
    baseBranch: string | null;
    machineId: string | null;
  }> = {},
) {
  return store.tasks.createPreset({
    name: "Test worker",
    providerId: "claude-code",
    modelId: "claude-sonnet-5",
    reasoningLevel: "high",
    serviceTier: "fast",
    permissionMode: "full",
    environmentKind: overrides.environmentKind ?? "project-default",
    baseBranch: overrides.baseBranch ?? null,
    machineId: overrides.machineId ?? null,
    instructions: "",
    builtin: false,
  });
}

describe("task delegation", () => {
  it("bounds delegated thread titles by display width", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...PRIMARY_HOST_PROJECT_SDK,
        threads: {
          spawn: async () => ({ id: "thr_wide_title" }),
          get: async () => makeThreadResponse({ id: "thr_wide_title", status: "starting" }),
        },
      },
    });
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Tasks plugin",
      prefix: "TASK",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "调".repeat(100),
    });
    registerDelegation(bb, store);
    const preset = createTestPreset(store);

    await harness.callRpc("delegate", {
      taskId: task.id,
      presetId: preset.id,
    });

    const title = `TASK-1 · ${"调".repeat(55)}`;
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([[expect.objectContaining({ title })]]);
    expect(displayWidth(title)).toBeLessThanOrEqual(120);

    await harness.dispose();
  });
});

describe("delegation to a preset without a pinned machine", () => {
  const MAC_ONLY = [{ hostId: "host_mac", isDefault: true }];

  const ALL_CONNECTED = { host_primary: "connected", host_mac: "connected" } as const;

  function setUp(
    project: ReturnType<typeof bbProject>,
    preset: Parameters<typeof createTestPreset>[1],
    {
      spawn = async () => ({ id: "thr_routed" }),
      hosts = ALL_CONNECTED,
      defaultWorktreeBaseBranch = "main",
    }: {
      spawn?: () => Promise<{ id: string }>;
      hosts?: Record<string, "connected" | "disconnected">;
      defaultWorktreeBaseBranch?: string | null;
    } = {},
  ) {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        projects: {
          get: async () => project,
          branches: async () => ({ defaultWorktreeBaseBranch }),
        },
        system: { config: async () => ({ primaryHostId: "host_primary" }) },
        hosts: {
          list: async () => hostList(hosts),
          get: async ({ hostId }: { hostId: string }) =>
            hostList(hosts).find((host) => host.id === hostId),
        },
        threads: {
          spawn,
          get: async () => makeThreadResponse({ id: "thr_routed", status: "starting" }),
        },
      },
    });
    const store = createStore(bb);
    const tracker = store.tasks.createProject({
      name: "Routing",
      prefix: "RTE",
      color: "blue",
      linkedBbProjectId: "proj_bb",
    });
    const task = store.tasks.createTask({ projectId: tracker.id, title: "Route me" });
    registerDelegation(bb, store);
    const presetId = createTestPreset(store, preset).id;
    return {
      harness,
      delegate: (extra: Record<string, string> = {}) =>
        harness.callRpc("delegate", { taskId: task.id, presetId, ...extra }),
      spawnedEnvironments: () =>
        harness.sdk
          .callsTo("threads.spawn")
          .map(([args]) => (args as { environment: unknown }).environment),
    };
  }

  it("names the project and its offline machines when no source is on a connected machine", async () => {
    const { harness, delegate, spawnedEnvironments } = setUp(
      bbProject("world-engine", MAC_ONLY),
      { environmentKind: "new-worktree" },
      { hosts: { host_primary: "connected", host_mac: "disconnected" } },
    );

    await expect(delegate()).rejects.toMatchObject({
      code: "handler_error",
      message:
        'bb project "world-engine" has no source folder on a connected machine; it lives on Local Mac',
    });
    expect(spawnedEnvironments()).toEqual([]);

    await harness.dispose();
  });

  it("names the resolved machine when it rejects the worktree", async () => {
    const { harness, delegate } = setUp(
      bbProject("world-engine", MAC_ONLY),
      { environmentKind: "project-default" },
      {
        spawn: async () => {
          throw Object.assign(new Error("HTTP 409: Host is not connected"), {
            code: "host_unavailable",
            status: 409,
          });
        },
      },
    );

    await expect(delegate()).rejects.toMatchObject({
      code: "handler_error",
      message: "Could not create a worktree on Local Mac from main: Host is not connected",
    });
    expect(harness.sdk.callsTo("projects.branches")).toEqual([
      [{ projectId: "proj_bb", hostId: "host_mac", limit: 1 }],
    ]);

    await harness.dispose();
  });
});

describe("delegation seed prompt", () => {
  it("captures task context and the complete report-back contract", () => {
    const project: Project = {
      id: "01J00000000000000000000001",
      name: "Tasks plugin",
      prefix: "TASK",
      nextTaskNumber: 4,
      color: "blue",
      folderId: null,
      linkedBbProjectId: "proj_tasks",
      createdAt: "2026-07-15T17:00:00.000Z",
    };
    const task: Task = {
      id: "01J00000000000000000000002",
      projectId: project.id,
      number: 1,
      key: "TASK-1",
      title: "Delegate work",
      description: "Implement **preset-driven** delegation.\n\nKeep the prompt useful.",
      status: "todo",
      priority: "high",
      dueDate: null,
      parentTaskId: null,
      position: 1_024,
      createdAt: "2026-07-15T17:01:00.000Z",
      updatedAt: "2026-07-15T17:01:00.000Z",
    };
    const subtask: Task = {
      ...task,
      id: "01J00000000000000000000003",
      number: 2,
      key: "TASK-2",
      title: "Add focused tests",
      status: "in_progress",
      parentTaskId: task.id,
    };
    const comments: Comment[] = [
      {
        id: "01J00000000000000000000004",
        taskId: task.id,
        source: { kind: "user" },
        authorName: "Sawyer",
        body: "Preserve the existing domain path.",
        notifiedCount: 0,
        createdAt: "2026-07-15T17:02:00.000Z",
      },
      {
        id: "01J00000000000000000000005",
        taskId: task.id,
        source: { kind: "agent", threadId: "thr_prior" },
        authorName: "Worker",
        body: "The schema study is complete.",
        notifiedCount: 0,
        createdAt: "2026-07-15T17:03:00.000Z",
      },
    ];

    expect(
      buildSeedPrompt({
        task,
        project,
        subtasks: [subtask],
        attachments: [
          {
            id: "01J00000000000000000000006",
            fileName: "delegation-notes.md",
          },
        ],
        recentComments: comments,
        presetInstructions: "Prefer focused changes.",
        extraInstructions: "Run the backend gates.",
      }),
    ).toMatchInlineSnapshot(`
      "# TASK-1 · Delegate work

      ## Description

      Implement **preset-driven** delegation.

      Keep the prompt useful.

      ## Project context

      - Name: Tasks plugin
      - Linked bb project: proj_tasks

      ## Sub-tasks

      - TASK-2 · Add focused tests (in_progress)

      ## Attachments

      - delegation-notes.md · 01J00000000000000000000006
        Fetch with: bb tasks attachment get 01J00000000000000000000006 --out <path>

      ## Recent comments

      ### Sawyer · user · 2026-07-15T17:02:00.000Z

      Preserve the existing domain path.

      ### Worker · agent · 2026-07-15T17:03:00.000Z

      The schema study is complete.

      ## Report-back contract

      You are working on task TASK-1. Use the bb tasks CLI: comment substantive updates (bb tasks comment TASK-1 --body ...), attach result artifacts, set status when done (bb tasks update TASK-1 --status in_review) or explain blockage in a comment. Your thread is already attached to the task.

      ## Preset instructions

      Prefer focused changes.

      ## Additional instructions

      Run the backend gates.
      "
    `);
  });
});
