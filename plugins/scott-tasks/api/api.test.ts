import { rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vite-plus/test";
import { registerAttachments } from "../attachments";
import { attachmentDownloadUrl } from "../shared/attachments";
import { tasksRpcContract } from "../shared/contract";
import { createComment, createStore, registerTasksApi } from ".";

describe("Tasks RPC domain API", () => {
  // BBP-246 review: list rows and a task page share one row per task, so every read must give the
  // same text, and a list read must not open image blobs.
  it("sizes images from recorded sizes alike in list, single and comment reads, without blobs", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerAttachments(bb, store.tasks);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Images", prefix: "IMG", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Hero" });
    const header = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
    header.write("IHDR", 12, "ascii");
    header.writeUInt32BE(640, 16);
    header.writeUInt32BE(480, 20);
    const uploaded = await harness.fetchHttp(
      "POST",
      `/attachments/upload?taskId=${task.id}&fileName=hero.png&mime=image%2Fpng`,
      { body: header, headers: { "content-type": "image/png" } },
    );
    const { attachmentId } = (await uploaded.json()) as { attachmentId: string };
    const unsized = `![hero](${attachmentDownloadUrl(attachmentId)})`;
    const sized = `![hero](${attachmentDownloadUrl(attachmentId, { width: 640, height: 480 })})`;
    store.tasks.updateTask(task.id, { description: `${unsized} \`${unsized}\`` });
    await createComment(bb, store, {
      taskId: task.id,
      authorName: "You",
      source: { kind: "user" },
      body: unsized,
      notify: false,
      awaitDelivery: false,
    });

    // The size is recorded, so the blob is no longer needed to read it.
    const blobPath = store.tasks.getAttachment(attachmentId)!.blobPath;
    const database = bb.storage
      .database()
      .prepare<[], { name: string; file: string }>("PRAGMA database_list")
      .all()
      .find((entry) => entry.name === "main")!;
    await rm(join(dirname(database.file), blobPath));

    const expected = `${sized} \`${unsized}\``;
    const single = tasksRpcContract.getTask.output.parse(
      await harness.callRpc("getTask", { taskId: task.id }),
    );
    const byKey = tasksRpcContract.getTaskByKey.output.parse(
      await harness.callRpc("getTaskByKey", { taskKey: task.key }),
    );
    const list = tasksRpcContract.listTasks.output.parse(
      await harness.callRpc("listTasks", { projectId: project.id }),
    );
    const comments = tasksRpcContract.listComments.output.parse(
      await harness.callRpc("listComments", { taskId: task.id }),
    );
    expect(single.task?.description).toBe(expected);
    expect(byKey.task?.description).toBe(expected);
    expect(list.tasks.find((entry) => entry.id === task.id)?.description).toBe(expected);
    expect(comments.comments.find((entry) => entry.source.kind === "user")?.body).toBe(sized);
    await harness.dispose();
  });
});

describe("Tasks RPC domain API: agent comments", () => {
  it("resolves the authoring provider badge for agent comments and falls back otherwise", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => {
            if (threadId === "thr_codex") {
              return makeThreadResponse({ id: threadId, providerId: "codex" });
            }
            if (threadId === "thr_custom") {
              return makeThreadResponse({
                id: threadId,
                providerId: "acp-custom",
              });
            }
            if (threadId === "thr_side_chat") {
              return makeThreadResponse({
                id: threadId,
                title: "Internal side chat",
                originKind: "fork",
                originPluginId: "side-chat",
                visibility: "hidden",
                providerId: "claude-code",
              });
            }
            if (threadId === "thr_uninstalled") {
              return makeThreadResponse({
                id: threadId,
                providerId: "acp-gone",
              });
            }
            throw new Error("thread_not_found");
          },
        },
        providers: {
          list: async () => [
            {
              id: "codex",
              displayName: "Codex",
              logoUrl: null,
              icon: { glyph: "Check" },
              strings: { iconTint: { light: "#123456", dark: "#abcdef" } },
            },
            { id: "claude-code", displayName: "Claude Code", logoUrl: null },
            {
              id: "acp-custom",
              displayName: "Custom Agent",
              logoUrl: "/api/v1/system/providers/acp-custom/logo",
            },
          ],
        },
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      name: "Providers",
      prefix: "PRV",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Provider badges",
    });
    const agentComment = (body: string, threadId: string): void => {
      store.tasks.createComment({
        taskId: task.id,
        source: { kind: "agent", threadId },
        authorName: `agent (${threadId})`,
        body,
      });
    };
    agentComment("Codex", "thr_codex");
    agentComment("Custom logo", "thr_custom");
    agentComment("Side chat", "thr_side_chat");
    agentComment("Uninstalled", "thr_uninstalled");
    agentComment("Missing thread", "thr_missing");
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "user" },
      authorName: "You",
      body: "Human note",
    });

    const result = tasksRpcContract.listComments.output.parse(
      await harness.callRpc("listComments", { taskId: task.id }),
    );
    const byBody = new Map(result.comments.map((comment) => [comment.body, comment]));
    const providerByBody = new Map(
      result.comments.map((comment) => [
        comment.body,
        comment.source.kind === "agent" ? comment.source.provider : null,
      ]),
    );
    expect(providerByBody.get("Codex")).toEqual({
      id: "codex",
      name: "Codex",
      logoUrl: null,
      icon: { glyph: "Check" },
      strings: { iconTint: { light: "#123456", dark: "#abcdef" } },
    });
    expect(providerByBody.get("Custom logo")).toEqual({
      id: "acp-custom",
      name: "Custom Agent",
      logoUrl: "/api/v1/system/providers/acp-custom/logo",
      icon: null,
      strings: { iconTint: null },
    });
    expect(providerByBody.get("Side chat")).toEqual({
      id: "claude-code",
      name: "Claude Code",
      logoUrl: null,
      icon: null,
      strings: { iconTint: null },
    });
    expect(byBody.get("Side chat")?.source).toMatchObject({ threadTitle: null });
    expect(providerByBody.get("Uninstalled")).toEqual({
      id: "acp-gone",
      name: "acp-gone",
      logoUrl: null,
      icon: null,
      strings: { iconTint: null },
    });
    expect(providerByBody.get("Missing thread")).toBeNull();
    expect(byBody.get("Human note")?.source).toEqual({ kind: "user" });
    expect(harness.sdk.callsTo("providers.list")).toHaveLength(1);
    await harness.dispose();
  });
});

describe("Tasks RPC domain API: bb lookups and comments", () => {
  it("searches threads and returns recent threads in updated order", async () => {
    const thread = (
      id: string,
      title: string | null,
      titleFallback: string | null,
      updatedAt: number,
      status: string,
    ) => ({ id, title, titleFallback, updatedAt, status });
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          search: async () => ({
            active: {
              results: [
                {
                  thread: thread("thr_old", "Old match", null, 10, "idle"),
                },
                {
                  thread: thread("thr_new", null, "New fallback", 30, "active"),
                },
              ],
            },
            archived: {
              results: [
                {
                  thread: thread("thr_middle", "Middle match", null, 20, "error"),
                },
              ],
            },
          }),
          list: async () => [
            thread("thr_recent_old", "Recent old", null, 40, "idle"),
            thread("thr_recent_new", null, "Recent new", 50, "starting"),
          ],
        },
      },
    });
    registerTasksApi(bb, createStore(bb));

    await expect(harness.callRpc("searchThreads", { query: "match", limit: 2 })).resolves.toEqual({
      threads: [
        { id: "thr_new", title: "New fallback", status: "active" },
        { id: "thr_middle", title: "Middle match", status: "error" },
      ],
    });
    await expect(harness.callRpc("searchThreads", { query: "" })).resolves.toEqual({
      threads: [
        { id: "thr_recent_new", title: "Recent new", status: "starting" },
        { id: "thr_recent_old", title: "Recent old", status: "idle" },
      ],
    });
    expect(harness.sdk.callsTo("threads.search")).toEqual([
      [{ query: "match", limitPerGroup: "10" }],
    ]);
    expect(harness.sdk.callsTo("threads.list")).toEqual([[{ limit: 10 }]]);
    await harness.dispose();
  });

  it("stores a plugin caller's comment author and source while client comments stay the user's", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Authors", prefix: "AUT", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Ask the user" });
    const captain = { experimental_caller: { kind: "plugin", pluginId: "captain" } } as const;
    const post = async (input: Record<string, unknown>, options?: typeof captain) =>
      tasksRpcContract.createComment.output.parse(
        await harness.callRpc(
          "createComment",
          { taskId: task.id, notify: false, ...input },
          options,
        ),
      ).comment;

    await expect(
      harness.callRpc("createComment", {
        taskId: task.id,
        body: "Asked: pick an account",
        notify: false,
        author: "Captain",
        source: "system",
      }),
    ).rejects.toMatchObject({ code: "forbidden" });
    const fromClient = await post({ body: "Plain note" });
    const asked = await post(
      { body: "Asked: pick an account", author: "Captain", source: "system" },
      captain,
    );
    const relayed = await post(
      { body: "Final: merged", author: "Merge", source: "agent", threadId: "thr_merge" },
      captain,
    );

    expect(
      [fromClient, asked, relayed].map(({ authorName, source }) => ({ authorName, source })),
    ).toEqual([
      { authorName: "You", source: { kind: "user" } },
      { authorName: "Captain", source: { kind: "system", origin: null } },
      { authorName: "Merge", source: { kind: "agent", threadId: "thr_merge" } },
    ]);
    expect(store.tasks.listComments(task.id).map((comment) => comment.source.kind)).toEqual([
      "user",
      "system",
      "agent",
    ]);
    await harness.dispose();
  });

  it("keeps the comment when delivery to the latest responder fails", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: async ({ threadId }) => makeThreadResponse({ id: threadId, status: "active" }),
          send: async (input) => {
            if (input.threadId === "thr_failing") {
              throw new Error("active turn finished");
            }
          },
        },
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      name: "Partial delivery",
      prefix: "PRT",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Keep comments durable",
    });
    for (const threadId of ["thr_success", "thr_failing"]) {
      store.tasks.upsertTaskThread({
        taskId: task.id,
        threadId,
        presetName: "Default",
        title: threadId,
        liveStatus: "working",
      });
    }
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "agent", threadId: "thr_success" },
      authorName: "Earlier agent",
      body: "Earlier reply",
    });
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "agent", threadId: "thr_failing" },
      authorName: "Latest agent",
      body: "Latest reply",
    });

    const result = tasksRpcContract.createComment.output.parse(
      await harness.callRpc("createComment", {
        taskId: task.id,
        body: "This comment must survive delivery failures.",
        notify: true,
      }),
    );

    expect(result.comment.notifiedCount).toBe(0);
    await expect.poll(() => harness.sdk.callsTo("threads.send").length).toBe(1);
    expect(store.tasks.getComment(result.comment.id)).toMatchObject({
      body: "This comment must survive delivery failures.",
      notifiedCount: 0,
    });
    expect(harness.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(harness.logEntries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: "warn",
          message: expect.stringContaining("thr_failing"),
        }),
      ]),
    );
    await harness.dispose();
  });
});

describe("Tasks RPC domain API: projects and tasks", () => {
  it("removes task and comment attachment blobs when deleting a task", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttachments(bb, store.tasks);
    const project = store.tasks.createProject({
      name: "Cleanup",
      prefix: "CLN",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Delete blobs",
    });
    const comment = store.tasks.createComment({
      taskId: task.id,
      source: { kind: "user" },
      authorName: "Sawyer",
      body: "Attached context",
    });

    try {
      const taskUpload = await harness.fetchHttp(
        "POST",
        `/attachments/upload?taskId=${task.id}&fileName=task.txt&mime=text%2Fplain`,
        { body: "task blob", headers: { "content-type": "text/plain" } },
      );
      const commentUpload = await harness.fetchHttp(
        "POST",
        `/attachments/upload?commentId=${comment.id}&fileName=comment.txt&mime=text%2Fplain`,
        { body: "comment blob", headers: { "content-type": "text/plain" } },
      );
      const taskAttachmentId = ((await taskUpload.json()) as { attachmentId: string }).attachmentId;
      const commentAttachmentId = ((await commentUpload.json()) as { attachmentId: string })
        .attachmentId;
      const taskAttachment = store.tasks.getAttachment(taskAttachmentId);
      const commentAttachment = store.tasks.getAttachment(commentAttachmentId);
      if (!taskAttachment || !commentAttachment) {
        throw new Error("attachment rows were not created");
      }
      const database = bb.storage
        .database()
        .prepare<[], { name: string; file: string }>("PRAGMA database_list")
        .all()
        .find((entry) => entry.name === "main");
      if (!database) throw new Error("test database path is missing");
      const blobDirectories = [taskAttachment, commentAttachment].map((attachment) =>
        dirname(join(dirname(database.file), attachment.blobPath)),
      );

      await expect(harness.callRpc("deleteTask", { taskId: task.id })).resolves.toEqual({
        deleted: true,
      });
      for (const blobDirectory of blobDirectories) {
        await expect(stat(blobDirectory)).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
    } finally {
      await harness.dispose();
    }
  });

  it("runs the project and task flow with comments, filtering, summary SQL, and invalidations", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);

    const projectResult = tasksRpcContract.createProject.output.parse(
      await harness.callRpc("createProject", {
        name: "Plugin",
        prefix: "PLUG",
        color: "blue",
      }),
    );
    const project = projectResult.project;
    const labelResult = tasksRpcContract.createLabel.output.parse(
      await harness.callRpc("createLabel", {
        projectId: project.id,
        name: "Backend",
        color: "green",
      }),
    );

    const createResult = tasksRpcContract.createTask.output.parse(
      await harness.callRpc("createTask", {
        projectId: project.id,
        title: "Ship domain API",
      }),
    );
    expect(createResult.ok).toBe(true);
    if (!createResult.ok) throw new Error(createResult.error.message);

    const updateResult = tasksRpcContract.updateTask.output.parse(
      await harness.callRpc("updateTask", {
        taskId: createResult.task.id,
        status: "in_review",
        priority: "high",
        dueDate: "2026-07-20",
        labelIds: [labelResult.label.id],
        authorName: "Sawyer",
      }),
    );
    expect(updateResult).toMatchObject({
      ok: true,
      task: { status: "in_review" },
    });
    expect(store.tasks.listComments(createResult.task.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          source: { kind: "system", origin: null },
          authorName: "Sawyer",
          body: "Status changed to In Review by Sawyer",
          notifiedCount: 0,
        }),
        expect.objectContaining({
          source: { kind: "system", origin: null },
          body: "Priority changed to High by Sawyer",
        }),
        expect.objectContaining({
          source: { kind: "system", origin: null },
          body: "Due date changed to 2026-07-20 by Sawyer",
        }),
        expect.objectContaining({
          source: { kind: "system", origin: null },
          body: "Labels changed to Backend by Sawyer",
        }),
      ]),
    );

    const moveResult = tasksRpcContract.boardMove.output.parse(
      await harness.callRpc("boardMove", {
        taskId: createResult.task.id,
        status: "done",
        authorName: "Sawyer",
      }),
    );
    expect(moveResult).toMatchObject({ ok: true, task: { status: "done" } });

    store.tasks.upsertTaskThread({
      taskId: createResult.task.id,
      threadId: "thr_worker",
      presetName: "Default",
      title: "Implement API",
      liveStatus: "working",
    });

    const listResult = tasksRpcContract.listTasks.output.parse(
      await harness.callRpc("listTasks", {
        projectId: project.id,
        statuses: ["done"],
      }),
    );
    expect(listResult.tasks).toEqual([
      expect.objectContaining({
        id: createResult.task.id,
        key: "PLUG-1",
        status: "done",
        labelIds: [labelResult.label.id],
      }),
    ]);

    const subtask = store.tasks.createTask({
      projectId: project.id,
      parentTaskId: createResult.task.id,
      title: "Nested implementation detail",
    });
    store.tasks.upsertTaskThread({
      taskId: subtask.id,
      threadId: "thr_subtask_worker",
      presetName: "Default",
      title: "Implement nested detail",
      liveStatus: "working",
    });
    store.tasks.createTask({
      projectId: project.id,
      title: "Open top-level follow-up",
      status: "todo",
    });
    store.tasks.createTask({
      projectId: project.id,
      title: "Canceled top-level follow-up",
      status: "canceled",
    });

    const openCount = tasksRpcContract.sidebarOpenTaskCount.output.parse(
      await harness.callRpc("sidebarOpenTaskCount", null),
    );
    expect(openCount).toEqual({ openTaskCount: 2 });

    const summary = tasksRpcContract.sidebarSummary.output.parse(
      await harness.callRpc("sidebarSummary", null),
    );
    expect(summary).toEqual({
      projects: [
        {
          projectId: project.id,
          taskCount: 3,
          activeAgentCount: 1,
        },
      ],
    });
    await expect(harness.callRpc("deleteProject", { projectId: project.id })).resolves.toEqual({
      ok: false,
      error: {
        code: "project_not_empty",
        message:
          "A project must be empty before it can be deleted; pass force: true to delete its tasks",
      },
    });
    expect(harness.realtimeSignals).toEqual(
      expect.arrayContaining([
        {
          channel: "projects:changed",
          payload: { projectId: project.id },
        },
        {
          channel: "tasks:changed",
          payload: { taskId: createResult.task.id, projectId: project.id },
        },
        {
          channel: "comments:changed",
          payload: { taskId: createResult.task.id },
        },
      ]),
    );

    await expect(
      harness.callRpc("updateProject", {
        projectId: project.id,
        prefix: "NEW",
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    await harness.dispose();
  });

  it("publishes every card a board move renumbers", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      name: "Board",
      prefix: "BRD",
      color: "blue",
    });
    const ids = ["A", "B", "C"].map(
      (title) => store.tasks.createTask({ projectId: project.id, title, status: "todo" }).id,
    );
    // Moving the bottom card to the top halves the top position each time,
    // so the column runs out of room and renumbers within ~30 moves.
    let changedIds: string[] = [];
    for (let move = 0; move < 40 && changedIds.length < 3; move += 1) {
      const order = store.tasks
        .listTasks({ projectId: project.id, statuses: ["todo"] })
        .map((task) => task.id);
      const before = harness.realtimeSignals.length;
      await harness.callRpc("boardMove", {
        taskId: order.at(-1),
        status: "todo",
        beforeTaskId: null,
        afterTaskId: order[0],
        authorName: "Sawyer",
      });
      changedIds = harness.realtimeSignals
        .slice(before)
        .filter((signal) => signal.channel === "tasks:changed")
        .map((signal) => (signal.payload as { taskId: string }).taskId);
    }
    expect([...changedIds].sort()).toEqual([...ids].sort());
    await harness.dispose();
  });

  it("allows legacy built-in rows to be renamed and deleted", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const preset = store.tasks.createPreset({
      name: "Sonnet · high",
      providerId: "claude-code",
      modelId: "claude-sonnet-5",
      reasoningLevel: "high",
      serviceTier: null,
      permissionMode: "full",
      environmentKind: "project-default",
      baseBranch: null,
      machineId: null,
      instructions: "",
      builtin: true,
    });

    const updated = await harness.callRpc("updatePreset", {
      presetId: preset.id,
      name: "Renamed",
      modelId: "claude-sonnet-6",
      permissionMode: "accept-edits",
    });
    expect(updated).toMatchObject({
      preset: {
        name: "Renamed",
        modelId: "claude-sonnet-6",
        permissionMode: "accept-edits",
        builtin: true,
      },
    });
    await expect(harness.callRpc("deletePreset", { presetId: preset.id })).resolves.toEqual({
      deleted: true,
    });
    expect(store.tasks.getPreset(preset.id)).toBeUndefined();

    await harness.dispose();
  });
});

describe("Tasks RPC domain API: thread links", () => {
  it("reads tasks by id, labels across projects, and attachment counts in one call each", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const alpha = store.tasks.createProject({ name: "Alpha", prefix: "ALP", color: "blue" });
    const beta = store.tasks.createProject({ name: "Beta", prefix: "BET", color: "green" });
    const first = store.tasks.createTask({ projectId: alpha.id, title: "First" });
    const second = store.tasks.createTask({ projectId: beta.id, title: "Second" });
    store.tasks.createTask({ projectId: beta.id, title: "Third" });
    store.tasks.createLabel({ projectId: alpha.id, name: "Bug", color: "red" });
    store.tasks.createLabel({ projectId: beta.id, name: "Docs", color: "blue" });
    for (const fileName of ["a.txt", "b.txt"]) {
      store.tasks.createAttachment({
        owner: { kind: "task", taskId: first.id },
        fileName,
        mime: "text/plain",
        sizeBytes: 1,
        blobPath: `blobs/${fileName}`,
        isImage: false,
      });
    }

    const byId = tasksRpcContract.listTasks.output.parse(
      await harness.callRpc("listTasks", { taskIds: [second.id, first.id] }),
    );
    expect(byId.tasks.map((task) => task.title).sort()).toEqual(["First", "Second"]);
    await expect(harness.callRpc("listTasks", { taskIds: [] })).resolves.toMatchObject({
      tasks: [],
    });

    const labels = tasksRpcContract.listLabels.output.parse(
      await harness.callRpc("listLabels", {}),
    );
    expect(labels.labels.map((label) => label.name)).toEqual(["Bug", "Docs"]);

    await expect(
      harness.callRpc("countTaskAttachments", { taskIds: [first.id, second.id, first.id] }),
    ).resolves.toEqual({
      counts: [
        { taskId: first.id, count: 2 },
        { taskId: second.id, count: 0 },
      ],
    });

    await harness.dispose();
  });

  it("shows each thread's pull request from Source Control, one entry per PR", async () => {
    const rows: Record<string, unknown> = {
      thr_writer00: {
        ...changeRow(prRow({ number: 12, state: "open" })),
        chips: [
          { id: "conflicts", label: "Conflicts", tone: "error", icon: "cross" },
          { id: "failed", label: "2 Failed", tone: "error", icon: "cross" },
          { id: "running", label: "1 Running", tone: "warning", icon: "dot" },
        ],
      },
      thr_reviewer0: changeRow(prRow({ number: 12, state: "open" })),
      thr_drafter00: changeRow(prRow({ number: 14, title: "Still a draft", state: "draft" })),
      thr_merger000: changeRow(prRow({ number: 9, title: "Older merged work", state: "merged" })),
      thr_closer000: changeRow(prRow({ number: 7, title: "Abandoned", state: "closed" })),
      thr_no_pr0000: changeRow(null),
      thr_no_repo00: { state: "none" },
      thr_no_remote: changeRow(null, { state: "unsupported" }),
      // GitHub couldn't be read: unknown, not "no PR".
      thr_gh_failed: changeRow(null, { state: "failed", at: null, problem: { kind: "auth" } }),
      // A failed re-read keeps the last good pull request.
      thr_gh_stale0: changeRow(prRow({ number: 5, title: "Last good read", state: "merged" }), {
        state: "failed",
        at: 1,
        problem: { kind: "timeout" },
      }),
      // The worktree is gone; Source Control remembers the thread's Change.
      thr_gone00000: {
        ...changeRow(prRow({ number: 6, title: "Landed", state: "merged" })),
        source: "remembered",
      },
      thr_garbled00: { state: "change", pullRequest: { number: "twelve" } },
      // thr_missing00 has no row.
    };
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: { plugins: sourceControlRpc({ status: (threadId) => rows[threadId] }) },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const task = taskWithThreads(store, [...Object.keys(rows), "thr_missing00"]);
    const threadOrder = store.tasks.listTaskThreads(task.id).map((thread) => thread.threadId);
    const inThreadOrder = (threadIds: string[]) =>
      [...threadIds].sort((left, right) => threadOrder.indexOf(left) - threadOrder.indexOf(right));

    const result = tasksRpcContract.listTaskPullRequests.output.parse(
      await harness.callRpc("listTaskPullRequests", { taskId: task.id }),
    );

    const byNumber = new Map(result.pullRequests.map((pr) => [pr.number, pr]));
    expect(byNumber.get(12)).toEqual({
      url: "https://github.com/acme/bb/pull/12",
      number: 12,
      title: "Fix the pill",
      state: "open",
      // Only Source Control's check chips, as it words them; the first thread's row wins.
      checks:
        byNumber.get(12)!.threadIds[0] === "thr_writer00"
          ? [
              { id: "failed", label: "2 Failed" },
              { id: "running", label: "1 Running" },
            ]
          : [],
      threadIds: inThreadOrder(["thr_writer00", "thr_reviewer0"]),
    });
    expect(byNumber.get(14)).toMatchObject({ state: "draft", threadIds: ["thr_drafter00"] });
    expect(byNumber.get(9)).toMatchObject({ state: "merged", threadIds: ["thr_merger000"] });
    expect(byNumber.get(7)).toMatchObject({ state: "closed", threadIds: ["thr_closer000"] });
    expect(byNumber.get(5)).toMatchObject({ state: "merged", threadIds: ["thr_gh_stale0"] });
    expect(byNumber.get(6)).toMatchObject({ state: "merged", threadIds: ["thr_gone00000"] });
    expect(result.pullRequests).toHaveLength(6);
    // Pull requests follow the task's thread order, by their first thread.
    const firstThreadPositions = result.pullRequests.map((pr) =>
      threadOrder.indexOf(pr.threadIds[0]!),
    );
    expect(firstThreadPositions).toEqual([...firstThreadPositions].sort((a, b) => a - b));
    expect(result.unavailableThreadIds).toEqual(
      inThreadOrder(["thr_garbled00", "thr_gh_failed", "thr_missing00"]),
    );
    // Every row was read just now except the failed one, which is asked again.
    expect(statusReads(harness)).toEqual([[...threadOrder].sort(), ["thr_gh_failed"]]);

    await harness.dispose();
  });
});

describe("Tasks RPC domain API: moves", () => {
  it("moves a task and its sub-tasks to another project, keeping old keys resolvable", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const ops = store.tasks.createProject({
      name: "Ops",
      prefix: "OPS",
      color: "orange",
    });
    const home = store.tasks.createProject({
      name: "Home",
      prefix: "HOME",
      color: "purple",
    });
    const opsUrgent = store.tasks.createLabel({
      projectId: ops.id,
      name: "Urgent",
      color: "red",
    });
    const opsInfra = store.tasks.createLabel({
      projectId: ops.id,
      name: "Infra",
      color: "gray",
    });
    const homeUrgent = store.tasks.createLabel({
      projectId: home.id,
      name: "urgent",
      color: "pink",
    });
    store.tasks.createTask({ projectId: home.id, title: "Existing" });
    const existingDone = store.tasks.createTask({
      projectId: home.id,
      title: "Existing done",
      status: "done",
    });
    const parent = store.tasks.createTask({
      projectId: ops.id,
      title: "Parent",
      status: "done",
    });
    const child = store.tasks.createTask({
      projectId: ops.id,
      title: "Child",
      parentTaskId: parent.id,
    });
    store.tasks.addTaskLabel(parent.id, opsUrgent.id);
    store.tasks.addTaskLabel(parent.id, opsInfra.id);
    store.tasks.addTaskLabel(child.id, opsInfra.id);

    const result = tasksRpcContract.moveTaskToProject.output.parse(
      await harness.callRpc("moveTaskToProject", {
        taskId: parent.id,
        projectId: home.id,
        authorName: "Jem",
      }),
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(result.task).toMatchObject({
      id: parent.id,
      projectId: home.id,
      key: "HOME-3",
      parentTaskId: null,
      status: "done",
    });
    expect(result.task.position).toBeGreaterThan(existingDone.position);

    const movedChild = store.tasks.getTask(child.id);
    expect(movedChild).toMatchObject({
      projectId: home.id,
      key: "HOME-4",
      parentTaskId: parent.id,
    });
    expect(store.tasks.getProject(home.id)?.nextTaskNumber).toBe(5);

    const homeInfra = store.tasks.listLabels(home.id).find((label) => label.name === "Infra");
    expect(homeInfra).toMatchObject({ color: "slategray" });
    expect([...result.task.labelIds].sort()).toEqual([homeUrgent.id, homeInfra?.id].sort());
    expect(store.tasks.listTaskLabels(child.id)).toEqual([
      { taskId: child.id, labelId: homeInfra?.id },
    ]);

    for (const [taskKey, id] of [
      ["OPS-1", parent.id],
      ["ops-2", child.id],
      ["HOME-3", parent.id],
    ] as const) {
      const found = tasksRpcContract.getTaskByKey.output.parse(
        await harness.callRpc("getTaskByKey", { taskKey }),
      );
      expect(found.task?.id).toBe(id);
    }

    expect(store.tasks.listComments(parent.id).at(-1)).toMatchObject({
      source: { kind: "system" },
      body: "Moved from OPS-1 to HOME-3 by Jem",
    });
    expect(store.tasks.listComments(child.id).at(-1)).toMatchObject({
      source: { kind: "system" },
      body: "Moved from OPS-2 to HOME-4 by Jem",
    });
    expect(harness.realtimeSignals).toEqual(
      expect.arrayContaining([
        {
          channel: "tasks:changed",
          payload: { taskId: parent.id, projectId: ops.id },
        },
        {
          channel: "tasks:changed",
          payload: { taskId: parent.id, projectId: home.id },
        },
      ]),
    );
    await harness.dispose();
  });

  it("flags project changes that delete or re-key tasks, and only those", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Review", prefix: "REV", color: "blue" });
    const other = store.tasks.createProject({ name: "Other", prefix: "OTH", color: "green" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Moved" });
    const label = store.tasks.createLabel({ projectId: project.id, name: "L1", color: "#ef4444" });
    const projectSignals = async (method: string, input: unknown) => {
      const before = harness.realtimeSignals.length;
      await harness.callRpc(method, input);
      return harness.realtimeSignals
        .slice(before)
        .filter((signal) => signal.channel === "projects:changed")
        .map((signal) => signal.payload);
    };

    // Label, colour, and folder edits rewrite no task's key.
    await expect(
      projectSignals("updateLabel", { labelId: label.id, color: "#3b82f6" }),
    ).resolves.toEqual([{ projectId: project.id }]);
    await expect(
      projectSignals("updateProject", { projectId: project.id, color: "red" }),
    ).resolves.toEqual([{ projectId: project.id }]);
    await expect(projectSignals("createFolder", { name: "Folder" })).resolves.toEqual([
      { projectId: null },
    ]);

    await expect(
      projectSignals("moveTaskToProject", { taskId: task.id, projectId: other.id }),
    ).resolves.toEqual([{ projectId: other.id, taskKeysChanged: true }]);
    await expect(
      projectSignals("renameProjectPrefix", { projectId: other.id, prefix: "NEW" }),
    ).resolves.toEqual([{ projectId: other.id, taskKeysChanged: true }]);
    await expect(
      projectSignals("deleteProject", { projectId: other.id, force: true }),
    ).resolves.toEqual([{ projectId: other.id, taskKeysChanged: true }]);
  });
});

function taskWithThreads(store: ReturnType<typeof createStore>, threadIds: readonly string[]) {
  const project = store.tasks.createProject({ name: "PRs", prefix: "PR", color: "blue" });
  const task = store.tasks.createTask({ projectId: project.id, title: "Ship it" });
  for (const threadId of threadIds) {
    store.tasks.upsertTaskThread({
      taskId: task.id,
      threadId,
      presetName: "Default",
      title: threadId,
      liveStatus: "working",
    });
  }
  return task;
}

// Source Control's public `statusForThread` and `refreshThread`, as another
// plugin reaches them through `bb.sdk.plugins.callRpc`.
function sourceControlRpc(handlers: {
  status: (threadId: string) => unknown;
  refresh?: (threadId: string) => void;
}) {
  return {
    async callRpc<TOutput>(args: {
      pluginId: string;
      method: string;
      input?: unknown;
      outputSchema: { parse(value: unknown): TOutput };
    }): Promise<TOutput> {
      expect(args.pluginId).toBe("source-control");
      if (args.method === "refreshThread") {
        handlers.refresh?.((args.input as { threadId: string }).threadId);
        return args.outputSchema.parse({ ok: true });
      }
      expect(args.method).toBe("statusForThread");
      const { keys } = args.input as { keys: string[] };
      return args.outputSchema.parse(
        Object.fromEntries(
          keys.flatMap((key) => {
            const row = handlers.status(key);
            return row === undefined ? [] : [[key, row]];
          }),
        ),
      );
    },
  };
}

function statusReads(harness: { sdk: { callsTo(path: string): unknown[][] } }) {
  return harness.sdk
    .callsTo("plugins.callRpc")
    .map(([args]) => args as { method: string; input: { keys: string[] } })
    .filter((args) => args.method === "statusForThread")
    .map((args) => [...args.input.keys].sort());
}

/** A `statusForThread` row for a thread whose checkout Source Control has read. */
/** A row read just now unless `forge` says otherwise. */
function changeRow(
  pullRequest: ReturnType<typeof prRow> | null,
  forge: Record<string, unknown> = { state: "read", at: Date.now() },
) {
  return {
    state: "change",
    key: "gh:acme/bb:acme:bb/fix-the-pill",
    branch: "bb/fix-the-pill",
    pullRequest,
    line: "Ready for review",
    source: "checkout",
    forge,
    chips: [],
    tone: "neutral",
    sort: 0,
  };
}

function prRow(
  overrides: Partial<{
    number: number;
    title: string;
    state: "open" | "draft" | "merged" | "closed";
  }> = {},
) {
  const number = overrides.number ?? 12;
  return {
    number,
    title: "Fix the pill",
    url: `https://github.com/acme/bb/pull/${number}`,
    state: "open" as const,
    ...overrides,
  };
}
