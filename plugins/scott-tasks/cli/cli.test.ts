import { isUtf8 } from "node:buffer";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vite-plus/test";

import { createStore } from "../api";
import plugin from "../server";

vi.mock("../attachments", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../attachments")>();
  const saveAttachmentFromBytes: typeof actual.saveAttachmentFromBytes = async (
    store,
    bytes,
    options,
  ) => {
    if (options.fileName === "boom.bin") {
      throw new Error("simulated blob write failure");
    }
    return actual.saveAttachmentFromBytes(store, bytes, options);
  };
  return { ...actual, saveAttachmentFromBytes };
});

function localFilesSdk() {
  return {
    read: async ({ path }: { path: string }) => {
      const stats = await stat(path).catch(() => null);
      if (!stats?.isFile()) throw new Error(`Path does not exist: ${path}`);
      if (stats.size > 25 * 1024 * 1024) {
        throw new Error(`File size ${stats.size} bytes exceeds the 25 MB limit`);
      }
      const contents = await readFile(path);
      const contentEncoding = isUtf8(contents) ? "utf8" : "base64";
      return {
        path,
        content: contents.toString(contentEncoding),
        contentEncoding,
        sizeBytes: stats.size,
      };
    },
    write: async ({
      path,
      content,
      contentEncoding,
      createParents,
    }: {
      path: string;
      content: string;
      contentEncoding?: "utf8" | "base64";
      createParents?: boolean;
    }) => {
      if (createParents) await mkdir(dirname(path), { recursive: true });
      await writeFile(path, Buffer.from(content, contentEncoding ?? "utf8"));
      return { outcome: "written", path };
    },
  };
}

/**
 * Run with BB_THREAD_ID set in the bb server's own process env, as when the
 * server was started from inside a bb thread. The CLI must ignore it.
 */
async function withServerThreadEnv(threadId: string, run: () => Promise<void>): Promise<void> {
  const previous = process.env.BB_THREAD_ID;
  process.env.BB_THREAD_ID = threadId;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.BB_THREAD_ID;
    else process.env.BB_THREAD_ID = previous;
  }
}

/** CLI context of an agent thread whose machine is the one running the tests. */
const LOCAL_THREAD = { threadId: "thr_local_worker" };

function localMachineSdk() {
  return {
    files: localFilesSdk(),
    threads: {
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({ id: threadId, environmentId: "env_local" }),
    },
    environments: { get: async () => ({ hostId: "host_local" }) },
  };
}

function stdout(result: { exitCode: number; stdout: string; stderr: string }): string {
  expect(result, result.stderr).toMatchObject({ exitCode: 0, stderr: "" });
  return result.stdout;
}

// oxlint-disable-next-line complexity/complexity -- each nested `it` is an independent case; the count is not branching.
describe("bb tasks CLI", () => {
  it("moves a task to another project and still resolves its old key", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);

    for (const [name, prefix] of [
      ["Operations", "OPS"],
      ["Home", "HOME"],
    ] as const) {
      stdout(await harness.runCli(["project", "create", "--name", name, "--prefix", prefix]));
    }
    stdout(await harness.runCli(["create", "--project", "OPS", "--title", "Wander"]));

    expect(stdout(await harness.runCli(["move", "ops-1", "--project", "home"]))).toBe(
      "Moved OPS-1 to HOME-1  Wander",
    );
    expect(JSON.parse(stdout(await harness.runCli(["show", "OPS-1", "--json"])))).toMatchObject({
      task: { key: "HOME-1" },
    });
    expect(
      JSON.parse(stdout(await harness.runCli(["move", "OPS-1", "--project", "HOME", "--json"]))),
    ).toMatchObject({ task: { key: "HOME-1" }, previousKey: "HOME-1" });

    await harness.dispose();
  });

  it("runs create, list, show, update, and comment through case-insensitive key addressing", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: async ({ threadId }) =>
            makeThreadResponse({
              id: threadId,
              title: "CLI provider worker",
              providerId: "codex",
            }),
        },
        providers: {
          list: async () => [{ id: "codex", displayName: "Codex", logoUrl: null }],
        },
      },
    });
    await plugin(bb);

    const projectResult = await harness.runCli([
      "project",
      "create",
      "--name",
      "CLI Project",
      "--prefix",
      "CLI",
      "--json",
    ]);
    const projectPayload = JSON.parse(stdout(projectResult));
    expect(projectPayload).toMatchObject({
      project: { name: "CLI Project", prefix: "CLI" },
    });

    const labelResult = await harness.runCli([
      "label",
      "create",
      "--project",
      "cli",
      "--name",
      "Backend",
      "--json",
    ]);
    expect(JSON.parse(stdout(labelResult))).toMatchObject({
      label: { name: "Backend", projectId: projectPayload.project.id },
    });

    const createResult = await harness.runCli([
      "create",
      "--project",
      "cli",
      "--title",
      "Ship the canonical CLI",
      "--description",
      "Created from the test harness.",
      "--priority",
      "medium",
      "--label",
      "Backend",
      "--json",
    ]);
    const createPayload = JSON.parse(stdout(createResult));
    expect(createPayload).toMatchObject({
      task: {
        key: "CLI-1",
        title: "Ship the canonical CLI",
        priority: "medium",
      },
    });

    const listResult = await harness.runCli(["list", "--project", "CLI"]);
    expect(stdout(listResult)).toContain(
      "KEY    STATUS   PRIORITY  DUE  TITLE                   LABELS   AGENTS",
    );
    expect(listResult.stdout).toContain(
      "CLI-1  backlog  medium    -    Ship the canonical CLI  Backend  0",
    );

    const showResult = await harness.runCli(["show", "cli-1", "--json"]);
    const showPayload = JSON.parse(stdout(showResult));
    expect(showPayload).toMatchObject({
      task: { id: createPayload.task.id, key: "CLI-1" },
      project: { prefix: "CLI" },
      labels: [{ name: "Backend" }],
      subtasks: [],
      attachments: [],
      taskThreads: [],
      comments: [],
    });

    const updateResult = await harness.runCli([
      "update",
      "cli-1",
      "--status",
      "in_progress",
      "--priority",
      "high",
      "--due",
      "2026-07-20",
      "--json",
    ]);
    expect(JSON.parse(stdout(updateResult))).toMatchObject({
      task: {
        id: createPayload.task.id,
        status: "in_progress",
        priority: "high",
        dueDate: "2026-07-20",
      },
    });

    const commentResult = await harness.runCli(
      ["comment", "CLI-1", "--body", "Ready for review.", "--json"],
      { threadId: "thr_cli_worker", projectId: "proj_bb" },
    );
    expect(JSON.parse(stdout(commentResult))).toMatchObject({
      comment: {
        taskId: createPayload.task.id,
        source: { kind: "agent", threadId: "thr_cli_worker" },
        authorName: "agent (thr_cli_worker)",
        body: "Ready for review.",
        notifiedCount: 0,
      },
    });

    const updatedShow = JSON.parse(
      stdout(await harness.runCli(["show", createPayload.task.id, "--json"])),
    );
    expect(updatedShow.comments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: { kind: "system", origin: null },
          body: "Status changed to In Progress by cli",
        }),
        expect.objectContaining({
          source: { kind: "system", origin: null },
          body: "Priority changed to High by cli",
        }),
        expect.objectContaining({
          source: {
            kind: "agent",
            threadId: "thr_cli_worker",
            threadTitle: "CLI provider worker",
            provider: {
              id: "codex",
              name: "Codex",
              logoUrl: null,
              icon: null,
              strings: { iconTint: null },
            },
          },
          body: "Ready for review.",
        }),
      ]),
    );

    const updatedShowTable = stdout(await harness.runCli(["show", createPayload.task.id]));
    expect(updatedShowTable).toContain(
      "TIME                      KIND    AUTHOR               PROVIDER  BODY",
    );
    const agentRow = updatedShowTable
      .split("\n")
      .find((line) => line.includes("Ready for review."));
    expect(agentRow).toContain("agent");
    expect(agentRow).toContain("CLI provider worker");
    expect(agentRow).toContain("Codex");

    await harness.dispose();
  });

  it("rejects conflicting or invalid parent updates without mutation", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);

    for (const project of [
      { name: "Relationships", prefix: "REL" },
      { name: "Other project", prefix: "OTH" },
    ]) {
      stdout(
        await harness.runCli([
          "project",
          "create",
          "--name",
          project.name,
          "--prefix",
          project.prefix,
        ]),
      );
    }
    const taskInputs: Array<{
      project: string;
      title: string;
      parent?: string;
    }> = [
      { project: "REL", title: "Root" },
      { project: "REL", title: "Nested child", parent: "REL-1" },
      { project: "REL", title: "Movable root" },
      { project: "REL", title: "Movable child", parent: "REL-3" },
      { project: "OTH", title: "Other root" },
    ];
    for (const taskInput of taskInputs) {
      stdout(
        await harness.runCli([
          "create",
          "--project",
          taskInput.project,
          "--title",
          taskInput.title,
          ...(taskInput.parent ? ["--parent", taskInput.parent] : []),
        ]),
      );
    }

    const conflicting = await harness.runCli([
      "update",
      "REL-3",
      "--parent",
      "REL-1",
      "--no-parent",
    ]);
    expect(conflicting).toMatchObject({ exitCode: 1, stdout: "" });
    expect(conflicting.stderr).toContain("--parent and --no-parent cannot be combined");
    expect(conflicting.stderr).toContain("Usage:\n  bb tasks update <key-or-id>");
    await expect(harness.runCli(["update", "REL-3"])).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "no task changes were provided\n",
    });
    await expect(harness.runCli(["update", "REL-3", "--parent", "REL-3"])).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "A task cannot be its own parent\n",
    });
    await expect(harness.runCli(["update", "REL-3", "--parent", "OTH-1"])).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "A sub-task must belong to the same project as its parent\n",
    });
    await expect(harness.runCli(["update", "REL-3", "--parent", "REL-2"])).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "Tasks support at most one level of sub-tasks\n",
    });
    await expect(harness.runCli(["update", "REL-3", "--parent", "REL-1"])).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "A task with sub-tasks cannot itself become a sub-task\n",
    });

    const unchanged = JSON.parse(stdout(await harness.runCli(["show", "REL-3", "--json"])));
    expect(unchanged.task).toMatchObject({
      key: "REL-3",
      parentTaskId: null,
    });
    expect(unchanged.subtasks).toEqual([
      expect.objectContaining({
        key: "REL-4",
        parentTaskId: unchanged.task.id,
      }),
    ]);

    await harness.dispose();
  });

  it("traverses a project whose former single JSON response exceeds 64 KiB", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    const store = createStore(bb);
    const project = store.tasks.createProject({
      name: "Large project",
      prefix: "BIG",
      color: "blue",
    });
    for (let index = 0; index < 180; index += 1) {
      store.tasks.createTask({
        projectId: project.id,
        title: `Large task ${String(index + 1).padStart(3, "0")}`,
        description: `Regression payload ${index} ${"x".repeat(512)}`,
        status: index % 2 === 0 ? "todo" : "in_progress",
        priority: index % 3 === 0 ? "high" : "none",
      });
    }
    expect(
      Buffer.byteLength(
        JSON.stringify({
          tasks: store.tasks.listTasks({ projectId: project.id }),
        }),
        "utf8",
      ),
    ).toBeGreaterThan(64 * 1024);

    const seen = new Set<string>();
    let cursor: string | null = null;
    let pageCount = 0;
    do {
      const result = await harness.runCli([
        "list",
        "--project",
        "BIG",
        "--sort",
        "priority",
        "--limit",
        "37",
        ...(cursor === null ? [] : ["--cursor", cursor]),
        "--json",
      ]);
      const page = JSON.parse(stdout(result)) as {
        tasks: Array<{ id: string }>;
        nextCursor: string | null;
        limit: number;
      };
      expect(page.limit).toBe(37);
      expect(page.tasks.length).toBeLessThanOrEqual(37);
      for (const task of page.tasks) {
        expect(seen.has(task.id)).toBe(false);
        seen.add(task.id);
      }
      cursor = page.nextCursor;
      pageCount += 1;
    } while (cursor !== null);

    expect(pageCount).toBe(5);
    expect(seen.size).toBe(180);

    const human = stdout(await harness.runCli(["list", "--project", "BIG", "--limit", "2"]));
    expect(human).toContain("More results are available.");
    expect(human).toContain("--limit 2 --cursor ");

    const invalidLimit = await harness.runCli(["list", "--project", "BIG", "--limit", "501"]);
    expect(invalidLimit.exitCode).toBe(1);
    expect(invalidLimit.stderr).toContain(
      "invalid value '501' for --limit. Expected an integer between 1 and 500",
    );

    await harness.dispose();
  });

  it("defaults create and list to the tracker project linked to CLI project context", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    const context = { projectId: "proj_linked" };

    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Linked",
        "--prefix",
        "LINK",
        "--link-bb-project",
        context.projectId,
      ]),
    );
    const task = JSON.parse(
      stdout(
        await harness.runCli(["create", "--title", "Uses project context", "--json"], context),
      ),
    ).task;
    expect(task).toMatchObject({
      key: "LINK-1",
      title: "Uses project context",
    });

    const listed = JSON.parse(stdout(await harness.runCli(["list", "--json"], context)));
    expect(listed.tasks).toEqual([expect.objectContaining({ id: task.id, agentsWorking: 0 })]);

    const missing = await harness.runCli(["create", "--title", "No link"], {
      projectId: "proj_missing",
    });
    expect(missing).toMatchObject({
      exitCode: 1,
      stdout: "",
      stderr:
        "no tracker project is linked to BB project proj_missing; pass --project or link one with bb tasks project update\n",
    });

    await harness.dispose();
  });

  it("returns single-line friendly errors for invalid statuses and unknown keys", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    stdout(await harness.runCli(["project", "create", "--name", "Errors", "--prefix", "ERR"]));
    stdout(await harness.runCli(["create", "--project", "ERR", "--title", "Validate errors"]));

    const invalidStatus = await harness.runCli(["update", "ERR-1", "--status", "almost-done"]);
    expect(invalidStatus).toMatchObject({ exitCode: 1, stdout: "" });
    expect(invalidStatus.stderr).toContain(
      "invalid value 'almost-done' for --status. Expected one of: backlog, todo, in_progress, in_review, done, canceled",
    );

    const invalidDueDate = await harness.runCli(["update", "ERR-1", "--due", "2026-02-31"]);
    expect(invalidDueDate).toMatchObject({ exitCode: 1, stdout: "" });
    expect(invalidDueDate.stderr).toContain("must be a valid calendar date in YYYY-MM-DD format");
    expect(invalidDueDate.stderr.trimEnd()).not.toContain("\n");

    await expect(harness.runCli(["show", "ERR-404"])).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "task not found: ERR-404\n",
    });

    await harness.dispose();
  });

  it("validates combined project and folder updates before mutating", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    stdout(
      await harness.runCli(["project", "create", "--name", "Atomic project", "--prefix", "ATOM"]),
    );
    stdout(await harness.runCli(["folder", "create", "--name", "Original folder"]));

    const invalidProjectUpdate = await harness.runCli([
      "project",
      "update",
      "ATOM",
      "--rename-prefix",
      "NEXT",
      "--link-bb-project",
      "not-a-project-id",
    ]);
    expect(invalidProjectUpdate).toMatchObject({ exitCode: 1, stdout: "" });
    expect(
      JSON.parse(stdout(await harness.runCli(["project", "show", "ATOM", "--json"]))).project,
    ).toMatchObject({ prefix: "ATOM", linkedBbProjectId: null });

    await expect(
      harness.runCli([
        "folder",
        "update",
        "Original folder",
        "--name",
        "Partially renamed",
        "--parent",
        "Missing parent",
      ]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: "folder not found: Missing parent\n",
    });
    const folders = JSON.parse(stdout(await harness.runCli(["folder", "list", "--json"]))).folders;
    expect(folders).toEqual([
      expect.objectContaining({
        name: "Original folder",
        parentFolderId: null,
      }),
    ]);

    await harness.dispose();
  });

  it("deletes a folder by name or id and unfiles its projects and subfolders", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    const parent = JSON.parse(
      stdout(await harness.runCli(["folder", "create", "--name", "Parent", "--json"])),
    ).folder;
    const child = JSON.parse(
      stdout(
        await harness.runCli([
          "folder",
          "create",
          "--name",
          "Child",
          "--parent",
          "Parent",
          "--json",
        ]),
      ),
    ).folder;
    const project = JSON.parse(
      stdout(
        await harness.runCli([
          "project",
          "create",
          "--name",
          "Filed project",
          "--prefix",
          "FILED",
          "--folder",
          "Parent",
          "--json",
        ]),
      ),
    ).project;
    const task = JSON.parse(
      stdout(
        await harness.runCli([
          "create",
          "--project",
          "FILED",
          "--title",
          "Survives folder delete",
          "--json",
        ]),
      ),
    ).task;

    await expect(harness.runCli(["folder", "delete", "Missing"])).resolves.toEqual({
      exitCode: 1,
      stdout: "",
      stderr: "folder not found: Missing\n",
    });
    await expect(harness.runCli(["folder", "delete"])).resolves.toMatchObject({
      exitCode: 1,
      stdout: "",
    });

    const deleted = JSON.parse(
      stdout(await harness.runCli(["folder", "delete", "parent", "--json"])),
    );
    expect(deleted).toMatchObject({
      deleted: true,
      folder: { id: parent.id, name: "Parent" },
      movedProjectIds: [project.id],
      movedFolderIds: [child.id],
    });

    expect(JSON.parse(stdout(await harness.runCli(["folder", "list", "--json"]))).folders).toEqual([
      expect.objectContaining({ id: child.id, parentFolderId: null }),
    ]);
    expect(
      JSON.parse(stdout(await harness.runCli(["project", "show", "FILED", "--json"]))).project,
    ).toMatchObject({ id: project.id, folderId: null });
    expect(
      JSON.parse(stdout(await harness.runCli(["show", task.key, "--json"]))).task,
    ).toMatchObject({ id: task.id });

    expect(stdout(await harness.runCli(["folder", "delete", child.id]))).toBe(
      "Deleted folder Child",
    );
    await expect(harness.runCli(["folder", "delete", child.id])).resolves.toMatchObject({
      exitCode: 1,
      stderr: `folder not found: ${child.id}\n`,
    });

    await harness.dispose();
  });

  it("creates, updates, lists, and deletes delegation presets", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        hosts: {
          list: async () => [
            { id: "host_air", name: "Sawyer Air" },
            { id: "host_box", name: "Build box" },
          ],
        },
      },
    });
    await plugin(bb);

    const created = JSON.parse(
      stdout(
        await harness.runCli([
          "preset",
          "create",
          "--name",
          "CLI worker",
          "--provider",
          "codex",
          "--model",
          "gpt-5.6-sol",
          "--reasoning",
          "high",
          "--service-tier",
          "ultrafast",
          "--permission",
          "accept-edits",
          "--environment",
          "worktree",
          "--base-branch",
          "main",
          "--machine",
          "Sawyer Air",
          "--instructions",
          "Start with the failing test.",
          "--json",
        ]),
      ),
    ).preset;
    expect(created).toMatchObject({
      name: "CLI worker",
      providerId: "codex",
      modelId: "gpt-5.6-sol",
      reasoningLevel: "high",
      serviceTier: "ultrafast",
      permissionMode: "accept-edits",
      environmentKind: "new-worktree",
      baseBranch: "main",
      machineId: "host_air",
      builtin: false,
    });
    const shown = stdout(await harness.runCli(["preset", "show", "CLI worker"]));
    expect(shown).toContain("Environment   worktree");
    expect(shown).toContain("Base branch   main");
    expect(shown).toContain("Machine       host_air");
    expect(shown).toContain("Service tier  ultrafast");

    const conflicting = await harness.runCli([
      "preset",
      "update",
      "CLI worker",
      "--service-tier",
      "fast",
      "--clear-service-tier",
    ]);
    expect(conflicting).toMatchObject({
      exitCode: 1,
      stderr: "Cannot combine --service-tier and --clear-service-tier.\n",
    });
    // "none" used to clear the tier; saving it as a tier would fail only at dispatch.
    const none = await harness.runCli(["preset", "update", "CLI worker", "--service-tier", "none"]);
    expect(none).toMatchObject({
      exitCode: 1,
      stderr: '"none" is not a service tier. Use --clear-service-tier to remove it.\n',
    });

    const updated = JSON.parse(
      stdout(
        await harness.runCli([
          "preset",
          "update",
          "CLI worker",
          "--reasoning",
          "ultra",
          "--clear-service-tier",
          "--name",
          "CLI reviewer",
          "--environment",
          "project-default",
          "--json",
        ]),
      ),
    ).preset;
    expect(updated).toMatchObject({
      id: created.id,
      name: "CLI reviewer",
      reasoningLevel: "ultra",
      serviceTier: null,
      environmentKind: "project-default",
      baseBranch: null,
      machineId: null,
    });

    const listTable = stdout(await harness.runCli(["preset", "list"]));
    expect(listTable).toContain("ENVIRONMENT");
    expect(listTable).toContain("BASE BRANCH");
    expect(listTable).toContain("MACHINE");
    expect(listTable).toContain("SERVICE TIER");

    const listed = JSON.parse(stdout(await harness.runCli(["preset", "list", "--json"]))).presets;
    expect(listed).toEqual([expect.objectContaining({ id: created.id, name: "CLI reviewer" })]);

    expect(
      JSON.parse(stdout(await harness.runCli(["preset", "delete", "CLI reviewer", "--json"]))),
    ).toMatchObject({ deleted: true, preset: { id: created.id } });

    await harness.dispose();
  });

  it("detaches a thread with `bb tasks detach` and lists live threads first", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            title: `Worker ${threadId}`,
            titleFallback: null,
            status: threadId === "thr_dead_worker" ? "error" : "idle",
          }),
          send: async () => undefined,
        },
      },
    });
    await plugin(bb);
    stdout(await harness.runCli(["project", "create", "--name", "Detach", "--prefix", "DET"]));
    stdout(await harness.runCli(["create", "--project", "DET", "--title", "Work"]));

    expect(stdout(await harness.runCli(["--help"]))).toContain(
      "bb tasks detach             Detach an agent thread from a task",
    );

    stdout(await harness.runCli(["attach", "DET-1", "--thread", "thr_dead_worker"]));
    stdout(await harness.runCli(["attach", "DET-1", "--thread", "thr_live_worker"]));
    const listed = JSON.parse(stdout(await harness.runCli(["threads", "DET-1", "--json"])));
    expect(listed.taskThreads.map((thread: { threadId: string }) => thread.threadId)).toEqual([
      "thr_live_worker",
      "thr_dead_worker",
    ]);

    expect(stdout(await harness.runCli(["detach", "DET-1", "--thread", "thr_dead_worker"]))).toBe(
      "Detached thr_dead_worker from DET-1",
    );
    await expect(
      harness.runCli(["detach", "DET-1", "--thread", "thr_dead_worker"]),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: "Thread thr_dead_worker is not attached to DET-1\n",
    });

    await withServerThreadEnv("thr_dead_worker", async () => {
      expect(
        JSON.parse(
          stdout(
            await harness.runCli(["detach", "DET-1", "--json"], { threadId: "thr_live_worker" }),
          ),
        ),
      ).toMatchObject({ task: { key: "DET-1" }, threadId: "thr_live_worker" });
      await expect(harness.runCli(["detach", "DET-1"])).resolves.toMatchObject({
        exitCode: 1,
        stderr: "missing --thread and no invoking bb thread\n",
      });
    });
    expect(
      JSON.parse(stdout(await harness.runCli(["threads", "DET-1", "--json"]))).taskThreads,
    ).toEqual([]);

    await harness.dispose();
  });

  it("attempts every --attach file after create and reports failures truthfully", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-tasks-cli-"));
    const firstPath = join(directory, "first.txt");
    const boomPath = join(directory, "boom.bin");
    const lastPath = join(directory, "last.txt");
    await writeFile(firstPath, "first", "utf8");
    await writeFile(boomPath, "will fail at blob write", "utf8");
    await writeFile(lastPath, "last", "utf8");
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: localMachineSdk(),
    });
    await plugin(bb);

    try {
      stdout(await harness.runCli(["project", "create", "--name", "Mixed", "--prefix", "MIX"]));

      const mixed = await harness.runCli(
        [
          "create",
          "--project",
          "mix",
          "--title",
          "Mixed outcome",
          "--attach",
          firstPath,
          "--attach",
          boomPath,
          "--attach",
          lastPath,
          "--json",
        ],
        LOCAL_THREAD,
      );
      expect(mixed.exitCode).toBe(1);
      expect(mixed.stderr).toContain("1 of 3 attachments failed");
      const payload = JSON.parse(mixed.stdout);
      expect(payload.task).toMatchObject({ key: "MIX-1" });
      expect(
        payload.attachments.map((attachment: { fileName: string }) => attachment.fileName),
      ).toEqual(["first.txt", "last.txt"]);
      expect(payload.failedAttachments).toEqual([
        { path: boomPath, error: "simulated blob write failure" },
      ]);
      const listed = JSON.parse(
        stdout(await harness.runCli(["attachment", "list", "MIX-1", "--json"])),
      );
      expect(listed.attachments).toHaveLength(2);

      const human = await harness.runCli(
        [
          "create",
          "--project",
          "mix",
          "--title",
          "Mixed outcome again",
          "--attach",
          firstPath,
          "--attach",
          boomPath,
        ],
        LOCAL_THREAD,
      );
      expect(human.exitCode).toBe(1);
      expect(human.stdout).toContain("Created MIX-2");
      expect(human.stdout).toContain("Attached first.txt");
      expect(human.stdout).toContain(`Failed to attach ${boomPath}: simulated blob write failure`);
      expect(human.stdout).toContain(
        `Retry with: bb tasks attachment add MIX-2 --file ${boomPath}`,
      );
    } finally {
      await rm(directory, { recursive: true, force: true });
      await harness.dispose();
    }
  });

  it("shows attached-thread pull requests in show output and JSON", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => ({
            id: threadId,
            title: `Worker ${threadId}`,
            titleFallback: null,
            status: "active",
          }),
        },
        plugins: sourceControlRpc((threadId) =>
          threadId === "thr_pr_worker"
            ? {
                state: "change",
                key: "gh:acme/bb:acme:bb/bb-15",
                branch: "bb/bb-15",
                pullRequest: {
                  number: 12,
                  title: "BB-15 Show PRs in tasks",
                  url: "https://github.com/acme/bb/pull/12",
                  state: "draft",
                },
                line: "Draft, waiting on you",
                chips: [],
                tone: "neutral",
                sort: 0,
              }
            : threadId === "thr_absent_pr"
              ? { state: "change", key: null, branch: "bb/no-pr", pullRequest: null }
              : { state: "none" },
        ),
      },
    });
    await plugin(bb);
    stdout(await harness.runCli(["project", "create", "--name", "PRs", "--prefix", "PRS"]));
    stdout(await harness.runCli(["create", "--project", "PRS", "--title", "Ship the pill"]));
    stdout(await harness.runCli(["attach", "PRS-1", "--thread", "thr_pr_worker"]));
    stdout(await harness.runCli(["attach", "PRS-1", "--thread", "thr_no_env_00"]));
    stdout(await harness.runCli(["attach", "PRS-1", "--thread", "thr_absent_pr"]));

    const shown = stdout(await harness.runCli(["show", "PRS-1"]));
    expect(shown).toContain("Pull requests");
    expect(shown).toContain("#12  draft  BB-15 Show PRs in tasks");
    expect(shown).toContain("https://github.com/acme/bb/pull/12");
    expect(shown).not.toContain("PR lookup unavailable");

    const payload = JSON.parse(stdout(await harness.runCli(["show", "PRS-1", "--json"])));
    expect(payload.pullRequests).toEqual([
      {
        url: "https://github.com/acme/bb/pull/12",
        number: 12,
        title: "BB-15 Show PRs in tasks",
        state: "draft",
        checks: [],
        threadIds: ["thr_pr_worker"],
      },
    ]);
    expect(payload.pullRequestUnavailableThreadIds).toEqual([]);

    await harness.dispose();
  });

  it("attaches comment files before waking the commenting thread's parent", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-tasks-cli-"));
    const reportPath = join(directory, "report.md");
    const notesPath = join(directory, "notes.txt");
    const pngPath = join(directory, "pixel.png");
    await writeFile(reportPath, "Final: report attached\n\nAll checks pass.\n", "utf8");
    await writeFile(notesPath, "notes\n", "utf8");
    await writeFile(pngPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...localMachineSdk(),
        threads: {
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse(
              threadId === LOCAL_THREAD.threadId
                ? { id: threadId, environmentId: "env_local", parentThreadId: "thr_captain" }
                : { id: threadId, status: "idle" },
            ),
          send: async () => undefined,
        },
      },
    });
    await plugin(bb);

    try {
      stdout(await harness.runCli(["project", "create", "--name", "Comments", "--prefix", "CMT"]));
      stdout(await harness.runCli(["create", "--project", "CMT", "--title", "Report back"]));

      const outsideThread = await harness.runCli([
        "comment",
        "CMT-1",
        "--body",
        "Final: done",
        "--notify-parent",
      ]);
      expect(outsideThread).toMatchObject({ exitCode: 1 });
      expect(outsideThread.stderr).toContain("--notify-parent needs an invoking bb thread");

      const posted = JSON.parse(
        stdout(
          await harness.runCli(
            [
              "comment",
              "cmt-1",
              "--body-file",
              reportPath,
              "--attach",
              notesPath,
              "--attach",
              pngPath,
              "--notify-parent",
              "--json",
            ],
            LOCAL_THREAD,
          ),
        ),
      );
      const [notes, pixel] = posted.attachments;
      expect(posted.attachments).toEqual([
        expect.objectContaining({
          owner: { kind: "comment", commentId: posted.comment.id },
          fileName: "notes.txt",
        }),
        expect.objectContaining({
          owner: { kind: "comment", commentId: posted.comment.id },
          fileName: "pixel.png",
          isImage: true,
        }),
      ]);
      expect(posted.parentNotification).toMatchObject({
        state: "delivered",
        targetThreadId: "thr_captain",
      });
      expect(harness.sdk.callsTo("threads.send")).toEqual([
        [
          {
            threadId: "thr_captain",
            input: [
              {
                type: "text",
                text: `[tasks] CMT-1 Final: report attached · thr_local_worker · ${notes.id} notes.txt, ${pixel.id} pixel.png`,
                mentions: [],
              },
            ],
            mode: "steer-if-active",
            senderThreadId: "thr_local_worker",
          },
        ],
      ]);
      const shown = JSON.parse(stdout(await harness.runCli(["show", "CMT-1", "--json"])));
      expect(shown.comments).toEqual([
        expect.objectContaining({
          body: "Final: report attached\n\nAll checks pass.\n",
          attachments: [
            expect.objectContaining({ id: notes.id }),
            expect.objectContaining({ id: pixel.id }),
          ],
        }),
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
      await harness.dispose();
    }
  });

  it("still wakes the parent when one comment file fails, and names the failed file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-tasks-cli-"));
    const okPath = join(directory, "ok.txt");
    const boomPath = join(directory, "boom.bin");
    await writeFile(okPath, "fine\n", "utf8");
    await writeFile(boomPath, "boom\n", "utf8");
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        ...localMachineSdk(),
        threads: {
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse(
              threadId === LOCAL_THREAD.threadId
                ? { id: threadId, environmentId: "env_local", parentThreadId: "thr_captain" }
                : { id: threadId, status: "idle" },
            ),
          send: async () => undefined,
        },
      },
    });
    await plugin(bb);

    try {
      stdout(await harness.runCli(["project", "create", "--name", "Partial", "--prefix", "PRT"]));
      stdout(await harness.runCli(["create", "--project", "PRT", "--title", "Partial report"]));

      const result = await harness.runCli(
        [
          "comment",
          "PRT-1",
          "--body",
          "Final: partial",
          "--attach",
          okPath,
          "--attach",
          boomPath,
          "--notify-parent",
        ],
        LOCAL_THREAD,
      );

      expect(result.exitCode).toBe(1);
      const lines = result.stdout.trim().split("\n");
      const commentId = lines[0]?.split(/\s+/).at(-1);
      const okId = lines[1]?.split(/\s+/).at(-1);
      expect(lines).toEqual([
        `Commented on PRT-1  ${commentId}`,
        `Attached ok.txt  ${okId}`,
        `Failed to attach ${boomPath}: simulated blob write failure`,
        `Retry with: bb tasks attachment add ${commentId} --file ${boomPath}`,
        "Woke parent thr_captain",
      ]);
      expect(result.stderr).toContain("do not re-post the comment");
      expect(harness.sdk.callsTo("threads.send")).toEqual([
        [
          expect.objectContaining({
            input: [
              expect.objectContaining({
                text: `[tasks] PRT-1 Final: partial · thr_local_worker · ${okId} ok.txt`,
              }),
            ],
          }),
        ],
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
      await harness.dispose();
    }
  });

  it("adds and downloads an attachment with an exact file round-trip", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bb-tasks-cli-"));
    const inputPath = join(directory, "input.txt");
    const pngPath = join(directory, "pixel.png");
    const outputPath = join(directory, "nested", "output.txt");
    await writeFile(inputPath, "attachment bytes from CLI\n", "utf8");
    await writeFile(pngPath, new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: localMachineSdk(),
    });
    await plugin(bb);

    try {
      stdout(await harness.runCli(["project", "create", "--name", "Files", "--prefix", "FILE"]));
      stdout(await harness.runCli(["create", "--project", "FILE", "--title", "Round-trip a file"]));

      const attachment = JSON.parse(
        stdout(
          await harness.runCli(
            ["attachment", "add", "FILE-1", "--file", inputPath, "--name", "renamed.txt", "--json"],
            LOCAL_THREAD,
          ),
        ),
      ).attachment;
      expect(attachment).toMatchObject({
        fileName: "renamed.txt",
        mime: "application/octet-stream",
        sizeBytes: 26,
        isImage: false,
      });

      const signalsBeforePng = harness.realtimeSignals.length;
      const pngAttachment = JSON.parse(
        stdout(
          await harness.runCli(
            ["attachment", "add", "FILE-1", "--file", pngPath, "--json"],
            LOCAL_THREAD,
          ),
        ),
      ).attachment;
      expect(pngAttachment).toMatchObject({
        fileName: "pixel.png",
        mime: "image/png",
        sizeBytes: 8,
        isImage: true,
      });
      expect(harness.realtimeSignals.slice(signalsBeforePng)).toEqual([
        {
          channel: "tasks:changed",
          payload: {
            taskId: pngAttachment.owner.taskId,
            projectId: expect.any(String),
          },
        },
      ]);

      stdout(
        await harness.runCli([
          "update",
          "FILE-1",
          "--description",
          `![pixel](/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=${pngAttachment.id})`,
        ]),
      );
      const signalsBeforeReferencedRemove = harness.realtimeSignals.length;
      const referencedRemove = await harness.runCli(["attachment", "remove", pngAttachment.id]);
      expect(referencedRemove.exitCode).toBe(1);
      expect(referencedRemove.stderr).toContain("is used in the task description");
      expect(harness.realtimeSignals).toHaveLength(signalsBeforeReferencedRemove);

      const listed = JSON.parse(
        stdout(await harness.runCli(["attachment", "list", "FILE-1", "--json"])),
      );
      expect(listed.attachments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: attachment.id }),
          expect.objectContaining({ id: pngAttachment.id }),
        ]),
      );

      const comment = JSON.parse(
        stdout(
          await harness.runCli([
            "comment",
            "FILE-1",
            "--body",
            "Attach the source to this comment.",
            "--json",
          ]),
        ),
      ).comment;
      const commentAttachment = JSON.parse(
        stdout(
          await harness.runCli(
            ["attachment", "add", comment.id, "--file", inputPath, "--json"],
            LOCAL_THREAD,
          ),
        ),
      ).attachment;
      expect(commentAttachment).toMatchObject({
        owner: { kind: "comment", commentId: comment.id },
      });
      const listedWithCommentAttachment = JSON.parse(
        stdout(await harness.runCli(["attachment", "list", "FILE-1", "--json"])),
      );
      expect(listedWithCommentAttachment.attachments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: attachment.id }),
          expect.objectContaining({ id: commentAttachment.id }),
        ]),
      );
      const shownWithCommentAttachment = JSON.parse(
        stdout(await harness.runCli(["show", "FILE-1", "--json"])),
      );
      expect(
        shownWithCommentAttachment.attachments.map((entry: { id: string }) => entry.id).sort(),
      ).toEqual([attachment.id, pngAttachment.id].sort());
      expect(shownWithCommentAttachment.comments).toContainEqual(
        expect.objectContaining({
          id: comment.id,
          attachments: [expect.objectContaining({ id: commentAttachment.id })],
        }),
      );

      stdout(
        await harness.runCli(
          ["attachment", "get", attachment.id, "--out", outputPath],
          LOCAL_THREAD,
        ),
      );
      expect(await readFile(outputPath, "utf8")).toBe("attachment bytes from CLI\n");

      const removed = JSON.parse(
        stdout(await harness.runCli(["attachment", "remove", attachment.id, "--json"])),
      );
      expect(removed).toMatchObject({
        deleted: true,
        attachment: { id: attachment.id },
      });
      const afterRemove = JSON.parse(
        stdout(await harness.runCli(["attachment", "list", "FILE-1", "--json"])),
      );
      expect(afterRemove.attachments.map((entry: { id: string }) => entry.id)).not.toContain(
        attachment.id,
      );

      const removeMissing = await harness.runCli(["attachment", "remove", attachment.id]);
      expect(removeMissing.exitCode).toBe(1);
      expect(removeMissing.stderr).toContain("attachment not found");

      const removedReferenced = JSON.parse(
        stdout(
          await harness.runCli([
            "attachment",
            "remove",
            pngAttachment.id,
            "--remove-references",
            "--json",
          ]),
        ),
      );
      expect(removedReferenced).toMatchObject({
        deleted: true,
        attachment: { id: pngAttachment.id },
      });
      const shownAfterReferencedRemove = JSON.parse(
        stdout(await harness.runCli(["show", "FILE-1", "--json"])),
      );
      expect(shownAfterReferencedRemove.task.description).not.toContain(pngAttachment.id);
    } finally {
      await harness.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps a thread's relative paths off another machine named with --machine", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        hosts: {
          list: async () => [
            { id: "host_server", name: "linux-builder" },
            { id: "host_mac", name: "Local Mac" },
          ],
        },
        threads: {
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({ id: threadId, environmentId: "env_server" }),
        },
        environments: { get: async () => ({ hostId: "host_server" }) },
        files: {
          read: async ({ path }: { path: string }) => ({
            path,
            content: "screenshot bytes",
            contentEncoding: "utf8",
            sizeBytes: 16,
          }),
        },
      },
    });
    await plugin(bb);
    stdout(await harness.runCli(["project", "create", "--name", "Cross", "--prefix", "CRS"]));
    stdout(await harness.runCli(["create", "--project", "CRS", "--title", "Mac screenshot"]));
    const serverThread = { threadId: "thr_server", cwd: "/home/codex/git/bb-plugins" };

    const relative = await harness.runCli(
      ["attachment", "add", "CRS-1", "--file", "./shot.png", "--machine", "Local Mac", "--json"],
      serverThread,
    );
    expect(relative.exitCode).toBe(1);
    expect(JSON.parse(relative.stdout)).toEqual({
      ok: false,
      error: {
        code: "invalid_path",
        message: "relative path needs a working directory on the target machine: ./shot.png",
        hint: "pass an absolute path",
      },
    });
    expect(harness.sdk.callsTo("files.read")).toEqual([]);

    stdout(
      await harness.runCli(
        ["attachment", "add", "CRS-1", "--file", "/Users/me/shot.png", "--machine", "Local Mac"],
        serverThread,
      ),
    );
    stdout(
      await harness.runCli(
        ["attachment", "add", "CRS-1", "--file", "notes.md", "--machine", "linux-builder"],
        serverThread,
      ),
    );
    expect(harness.sdk.callsTo("files.read")).toEqual([
      [{ hostId: "host_mac", path: "/Users/me/shot.png" }],
      [{ hostId: "host_server", path: "/home/codex/git/bb-plugins/notes.md" }],
    ]);

    await harness.dispose();
  });

  it("dispatches as a child thread with a base branch", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        projects: {
          get: async () => ({
            id: "proj_crew",
            name: "crew",
            kind: "standard",
            sources: [{ hostId: "host_primary", isDefault: true }],
          }),
        },
        hosts: { list: async () => [{ id: "host_primary", name: "dev", status: "connected" }] },
        threads: {
          spawn: async () => ({ id: "thr_crew" }),
          get: async () => makeThreadResponse({ id: "thr_crew", status: "starting" }),
        },
      },
    });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Crew",
        "--prefix",
        "CRW",
        "--link-bb-project",
        "proj_crew",
      ]),
    );
    stdout(await harness.runCli(["create", "--project", "CRW", "--title", "Crew work"]));
    stdout(
      await harness.runCli([
        "preset",
        "create",
        "--name",
        "Crew worker",
        "--provider",
        "codex",
        "--model",
        "gpt-5.6-sol",
        "--reasoning",
        "high",
        "--permission",
        "full",
      ]),
    );

    const missingParent = await harness.runCli([
      "delegate",
      "CRW-1",
      "--preset",
      "Crew worker",
      "--parent-notifications",
      "stuck",
    ]);
    expect(missingParent).toMatchObject({
      exitCode: 1,
      stderr: "--parent-notifications requires --parent-thread\n",
    });

    const result = await harness.runCli([
      "delegate",
      "CRW-1",
      "--preset",
      "Crew worker",
      "--parent-thread",
      "thr_captain",
      "--parent-notifications",
      "stuck",
      "--base-branch",
      "scott/captain",
    ]);
    expect(stdout(result)).toBe("thr_crew");
    expect(harness.sdk.callsTo("threads.spawn")).toEqual([
      [
        expect.objectContaining({
          parentThreadId: "thr_captain",
          parentNotifications: "stuck",
          environment: {
            type: "host",
            hostId: "host_primary",
            workspace: {
              type: "managed-worktree",
              baseBranch: { kind: "named", name: "scott/captain" },
            },
          },
        }),
      ],
    ]);

    await harness.dispose();
  });

  it("answers `bb tasks get` and points --project at tracker projects", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    await plugin(bb);
    stdout(
      await harness.runCli([
        "project",
        "create",
        "--name",
        "Linked",
        "--prefix",
        "LINK",
        "--link-bb-project",
        "proj_linked",
      ]),
    );
    const task = JSON.parse(
      stdout(
        await harness.runCli([
          "create",
          "--project",
          "LINK",
          "--title",
          "Addressed by key",
          "--json",
        ]),
      ),
    ).task;

    expect(
      JSON.parse(stdout(await harness.runCli(["get", "link-1", "--json"]))).task,
    ).toMatchObject({ id: task.id, key: "LINK-1" });

    const unknownBbProject = await harness.runCli(["list", "--project", "proj_unknown"]);
    expect(unknownBbProject.exitCode).toBe(1);
    expect(unknownBbProject.stderr).toContain("project not found: proj_unknown");
    expect(unknownBbProject.stderr).toContain("is a bb project id");
    expect(unknownBbProject.stderr).toContain("bb tasks project list");

    const linkedBbProject = await harness.runCli(["list", "--project", "proj_linked", "--json"]);
    expect(linkedBbProject.exitCode).toBe(1);
    expect(JSON.parse(linkedBbProject.stdout)).toMatchObject({
      ok: false,
      error: {
        code: "project_not_found",
        hint: "proj_linked is a bb project id; its tracker project is LINK — re-run with --project LINK",
      },
    });

    const missingProject = await harness.runCli(["label", "list"], {
      projectId: "proj_linked",
    });
    expect(missingProject.exitCode).toBe(1);
    expect(missingProject.stderr).toContain("missing required option --project");
    expect(missingProject.stderr).toContain("re-run with --project LINK");

    await harness.dispose();
  });
});

// Source Control's `statusForThread` keyed read; `refreshThread` succeeds
// without changing the rows.
function sourceControlRpc(row: (threadId: string) => unknown) {
  return {
    async callRpc<TOutput>(args: {
      pluginId: string;
      method: string;
      input?: unknown;
      outputSchema: { parse(value: unknown): TOutput };
    }): Promise<TOutput> {
      expect(args.pluginId).toBe("source-control");
      if (args.method === "refreshThread") return args.outputSchema.parse({ ok: true });
      const { keys } = args.input as { keys: string[] };
      return args.outputSchema.parse(Object.fromEntries(keys.map((key) => [key, row(key)])));
    },
  };
}
