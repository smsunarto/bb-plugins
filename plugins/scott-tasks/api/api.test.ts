import { rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { registerAttachments } from "../attachments";
import { attachmentDownloadUrl } from "../shared/attachments";
import { tasksRpcContract } from "../shared/contract";
import { createComment, createStore, registerTasksApi } from ".";

describe("Tasks RPC domain API", () => {
  it("returns each comment's attachment metadata in the comments response", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Activity", prefix: "ACT", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Activity attachments" });
    const comment = store.tasks.createComment({
      taskId: task.id,
      source: { kind: "user" },
      authorName: "You",
      body: "See sketch",
    });
    const attachment = store.tasks.createAttachment({
      owner: { kind: "comment", commentId: comment.id },
      fileName: "sketch.png",
      mime: "image/png",
      sizeBytes: 42,
      blobPath: "blobs/sketch.png",
      isImage: true,
    });
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "user" },
      authorName: "You",
      body: "No files here",
    });
    const otherTask = store.tasks.createTask({ projectId: project.id, title: "Other task" });
    const otherComment = store.tasks.createComment({
      taskId: otherTask.id,
      source: { kind: "user" },
      authorName: "You",
      body: "Another task's file",
    });
    store.tasks.createAttachment({
      owner: { kind: "comment", commentId: otherComment.id },
      fileName: "other.png",
      mime: "image/png",
      sizeBytes: 7,
      blobPath: "blobs/other.png",
      isImage: true,
    });
    const result = tasksRpcContract.listComments.output.parse(
      await harness.callRpc("listComments", { taskId: task.id }),
    );
    expect(result.comments.map((entry) => entry.attachments.map((file) => file.id))).toEqual([
      [attachment.id],
      [],
    ]);
    expect(result.comments[0]?.attachments).toEqual([
      expect.objectContaining({ id: attachment.id, fileName: "sketch.png", sizeBytes: 42 }),
    ]);
    expect(result.comments[0]?.attachments[0]).not.toHaveProperty("blobPath");
    await harness.dispose();
  });

  // An image without a stored size pushed the description down when it loaded (BBP-246).
  it("gives attachment images their pixel size on upload and in every task read", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerAttachments(bb, store.tasks);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Images", prefix: "IMG", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Hero" });
    const header = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
    header.write("IHDR", 12, "ascii");
    header.writeUInt32BE(702, 16);
    header.writeUInt32BE(361, 20);
    const uploaded = await harness.fetchHttp(
      "POST",
      `/attachments/upload?taskId=${task.id}&fileName=hero.png&mime=image%2Fpng`,
      { body: header, headers: { "content-type": "image/png" } },
    );
    const { attachmentId, url } = (await uploaded.json()) as { attachmentId: string; url: string };
    const size = { width: 702, height: 361 };
    expect(url).toBe(attachmentDownloadUrl(attachmentId, size));

    // A description written without the size, as an agent or an older client writes it.
    store.tasks.updateTask(task.id, {
      description: `![hero](${attachmentDownloadUrl(attachmentId)})`,
    });
    const read = tasksRpcContract.getTask.output.parse(
      await harness.callRpc("getTask", { taskId: task.id }),
    );
    expect(read.task?.description).toBe(`![hero](${attachmentDownloadUrl(attachmentId, size)})`);
    await harness.dispose();
  });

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

  it("returns a task page's parent and sub-tasks with the task when asked", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Pages", prefix: "PG", color: "blue" });
    const parent = store.tasks.createTask({ projectId: project.id, title: "Parent" });
    const child = store.tasks.createTask({
      projectId: project.id,
      title: "Child",
      parentTaskId: parent.id,
    });

    const plain = tasksRpcContract.getTaskByKey.output.parse(
      await harness.callRpc("getTaskByKey", { taskKey: parent.key }),
    );
    expect(plain.related).toBeUndefined();
    const withChildren = tasksRpcContract.getTaskByKey.output.parse(
      await harness.callRpc("getTaskByKey", { taskKey: parent.key, withRelated: true }),
    );
    expect(withChildren.related?.map((task) => task.id)).toEqual([child.id]);
    const withParent = tasksRpcContract.getTaskByKey.output.parse(
      await harness.callRpc("getTaskByKey", { taskKey: child.key, withRelated: true }),
    );
    expect(withParent.related?.map((task) => task.id)).toEqual([parent.id]);
    await harness.dispose();
  });

  // BBP-246 review: the client shows an edit's activity lines at once under ids it chose, and
  // matches each to the server's row by id, never by its words.
  it("writes an edit's activity lines under the ids the client chose, once each", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Ids", prefix: "IDS", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Pick" });
    const chosen = ["01HZZZZZZZZZZZZZZZZZZZZZA1", "01HZZZZZZZZZZZZZZZZZZZZZA2"];
    const update = async (input: object) =>
      tasksRpcContract.updateTask.output.parse(
        await harness.callRpc("updateTask", { taskId: task.id, ...input }),
      );

    const first = await update({ status: "done", priority: "high", activityIds: chosen });
    expect(first).toMatchObject({ ok: true, activityIds: chosen });
    expect(store.tasks.listComments(task.id).map(({ id }) => id)).toEqual(chosen);

    // A write replaying a taken id gets a fresh one, and an edit with fewer lines uses fewer ids.
    const second = await update({ status: "todo", activityIds: chosen });
    expect(second.ok && second.activityIds).toHaveLength(1);
    expect(second.ok && second.activityIds?.[0]).not.toBe(chosen[0]);
    expect(store.tasks.listComments(task.id)).toHaveLength(3);
    await harness.dispose();
  });

  it("deletes through the typed RPC policy and rejects saved-description references", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerAttachments(bb, store.tasks);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      name: "Attachments",
      prefix: "ATT",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Referenced image",
    });
    const uploaded = await harness.fetchHttp(
      "POST",
      `/attachments/upload?taskId=${task.id}&fileName=diagram.png&mime=image%2Fpng`,
      { body: "image", headers: { "content-type": "image/png" } },
    );
    const { attachmentId } = (await uploaded.json()) as {
      attachmentId: string;
    };
    store.tasks.updateTask(task.id, {
      description: `![diagram](${attachmentDownloadUrl(attachmentId)})`,
    });
    const signalsBeforeConflict = harness.realtimeSignals.length;

    const conflict = tasksRpcContract.deleteAttachment.output.parse(
      await harness.callRpc("deleteAttachment", { attachmentId }),
    );
    expect(conflict).toEqual({
      ok: false,
      error: {
        code: "attachment_referenced",
        message:
          'Attachment "diagram.png" is used in the task description. Remove it from the description before deleting the attachment.',
      },
    });
    expect(store.tasks.getAttachment(attachmentId)).toBeDefined();
    expect(harness.realtimeSignals).toHaveLength(signalsBeforeConflict);

    const deleted = tasksRpcContract.deleteAttachment.output.parse(
      await harness.callRpc("deleteAttachment", {
        attachmentId,
        removeDescriptionReferences: true,
      }),
    );
    expect(deleted).toMatchObject({
      ok: true,
      deleted: true,
      attachment: { id: attachmentId },
    });
    expect(store.tasks.getAttachment(attachmentId)).toBeUndefined();
    expect(store.tasks.getTask(task.id)?.description).toBe("");
    expect(harness.realtimeSignals.at(-1)).toEqual({
      channel: "tasks:changed",
      payload: { taskId: task.id, projectId: project.id },
    });

    await expect(harness.callRpc("deleteAttachment", { attachmentId })).resolves.toEqual({
      ok: true,
      deleted: false,
      attachment: null,
    });
    await harness.dispose();
  });
});

describe("Tasks RPC domain API: agent comments", () => {
  it("persists one successful notification to the latest replying agent", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: async ({ threadId }) => makeThreadResponse({ id: threadId, status: "active" }),
          send: async () => undefined,
        },
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      name: "Notifications",
      prefix: "NTF",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Notify workers",
    });
    for (const [threadId, liveStatus] of [
      ["thr_one", "working"],
      ["thr_two", "working"],
      ["thr_done", "completed"],
    ] as const) {
      store.tasks.upsertTaskThread({
        taskId: task.id,
        threadId,
        presetName: "Default",
        title: threadId,
        liveStatus,
      });
    }
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "agent", threadId: "thr_one" },
      authorName: "First agent",
      body: "First reply",
    });
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "agent", threadId: "thr_two" },
      authorName: "Second agent",
      body: "Latest reply",
    });

    const result = tasksRpcContract.createComment.output.parse(
      await harness.callRpc("createComment", {
        taskId: task.id,
        body: "Keep both workers aligned.",
        notify: true,
      }),
    );

    expect(result.comment.notifiedCount).toBe(0);
    await expect.poll(() => store.tasks.getComment(result.comment.id)?.notifiedCount).toBe(1);
    expect(harness.sdk.callsTo("threads.send")).toEqual([
      [expect.objectContaining({ threadId: "thr_two" })],
    ]);
    expect(harness.realtimeSignals.at(-1)).toEqual({
      channel: "comments:changed",
      payload: { taskId: task.id },
    });
    await harness.dispose();
  });

  it.each(["get", "send"] as const)(
    "returns and publishes a saved comment while notification %s is blocked",
    async (blockedOperation) => {
      let releaseDelivery = () => {};
      const deliveryGate = new Promise<void>((resolve) => {
        releaseDelivery = resolve;
      });
      const { bb, harness } = createFakePluginHost({
        pluginId: "tasks",
        sdk: {
          threads: {
            get: async ({ threadId }) => {
              if (blockedOperation === "get") await deliveryGate;
              return makeThreadResponse({ id: threadId, status: "active" });
            },
            send: async () => {
              if (blockedOperation === "send") await deliveryGate;
            },
          },
        },
      });
      const store = createStore(bb);
      registerTasksApi(bb, store);
      const project = store.tasks.createProject({
        name: "Delivery gate",
        prefix: "GATE",
        color: "blue",
      });
      const task = store.tasks.createTask({
        projectId: project.id,
        title: "Persist before delivery",
      });
      store.tasks.upsertTaskThread({
        taskId: task.id,
        threadId: "thr_delivery_gate",
        presetName: "Default",
        title: "thr_delivery_gate",
        liveStatus: "working",
      });
      store.tasks.createComment({
        taskId: task.id,
        source: { kind: "agent", threadId: "thr_delivery_gate" },
        authorName: "Worker",
        body: "Prior reply",
      });
      const signalsBefore = harness.realtimeSignals.length;
      let responseReturned = false;
      const response = harness
        .callRpc("createComment", { taskId: task.id, body: "New context", notify: true })
        .then((result) => {
          responseReturned = true;
          return tasksRpcContract.createComment.output.parse(result);
        });
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(store.tasks.listComments(task.id)).toHaveLength(2);
        expect(responseReturned).toBe(true);
        const { comment } = await response;
        expect(comment.notifiedCount).toBe(0);
        expect(harness.realtimeSignals.slice(signalsBefore)).toEqual([
          { channel: "comments:changed", payload: { taskId: task.id } },
        ]);
        releaseDelivery();
        await expect.poll(() => store.tasks.getComment(comment.id)?.notifiedCount).toBe(1);
        expect(harness.realtimeSignals.slice(signalsBefore)).toEqual([
          { channel: "comments:changed", payload: { taskId: task.id } },
          { channel: "comments:changed", payload: { taskId: task.id } },
        ]);
      } finally {
        releaseDelivery();
        await response;
        await harness.dispose();
      }
    },
  );

  it("resolves the live thread title for agent comments and falls back otherwise", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        threads: {
          get: async ({ threadId }: { threadId: string }) => {
            if (threadId === "thr_titled") {
              return makeThreadResponse({
                id: threadId,
                title: "Fix the login bug",
              });
            }
            if (threadId === "thr_fallback_only") {
              return makeThreadResponse({
                id: threadId,
                title: null,
                titleFallback: "Untitled work",
              });
            }
            if (threadId === "thr_blank_title") {
              return makeThreadResponse({
                id: threadId,
                title: "   ",
                titleFallback: "Recovered fallback",
              });
            }
            if (threadId === "thr_side_chat") {
              return makeThreadResponse({
                id: threadId,
                title: "Internal side chat",
                originKind: "fork",
                originPluginId: "side-chat",
                visibility: "hidden",
              });
            }
            throw new Error("thread_not_found");
          },
        },
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      name: "Notifications",
      prefix: "NTF",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Wire up comments",
    });
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "agent", threadId: "thr_titled" },
      authorName: "agent (thr_titled)",
      body: "Titled",
    });
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "agent", threadId: "thr_fallback_only" },
      authorName: "agent (thr_fallback_only)",
      body: "Fallback title",
    });
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "agent", threadId: "thr_blank_title" },
      authorName: "agent (thr_blank_title)",
      body: "Blank title",
    });
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "agent", threadId: "thr_side_chat" },
      authorName: "agent (thr_side_chat)",
      body: "Side chat",
    });
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "agent", threadId: "thr_missing" },
      authorName: "agent (thr_missing)",
      body: "Missing thread",
    });
    store.tasks.createComment({
      taskId: task.id,
      source: { kind: "user" },
      authorName: "You",
      body: "Human note",
    });

    const result = tasksRpcContract.listComments.output.parse(
      await harness.callRpc("listComments", { taskId: task.id }),
    );
    const sourceByBody = new Map(result.comments.map((comment) => [comment.body, comment.source]));
    expect(sourceByBody.get("Titled")).toMatchObject({ threadTitle: "Fix the login bug" });
    expect(sourceByBody.get("Fallback title")).toMatchObject({ threadTitle: "Untitled work" });
    expect(sourceByBody.get("Blank title")).toMatchObject({ threadTitle: "Recovered fallback" });
    expect(sourceByBody.get("Side chat")).toMatchObject({ threadTitle: null });
    expect(sourceByBody.get("Missing thread")).toMatchObject({ threadTitle: null });
    expect(sourceByBody.get("Human note")).toEqual({ kind: "user" });
    expect(harness.sdk.callsTo("threads.get")).toHaveLength(5);
    await harness.dispose();
  });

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
  it("lists bb workspace projects as id/name options", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        projects: {
          list: async () => [
            { id: "proj_personal", name: "Personal", extra: "dropped" },
            { id: "proj_bb", name: "bb" },
          ],
        },
      },
    });
    registerTasksApi(bb, createStore(bb));

    const result = tasksRpcContract.listBbProjects.output.parse(
      await harness.callRpc("listBbProjects", null),
    );
    expect(result.bbProjects).toEqual([
      { id: "proj_personal", name: "Personal" },
      { id: "proj_bb", name: "bb" },
    ]);
    expect(harness.sdk.callsTo("projects.list")).toEqual([[{ includePersonal: true }]]);
    await harness.dispose();
  });

  // BBP-246 review: the task page named its dispatch target by raw id until the bb-projects read
  // landed, then the shorter name let the rail's row un-wrap and the page jumped 50px. Round 2:
  // waiting on bb for that name held back every local project row, linked or not.
  it("lists local projects at once, with the linked name stored from a background lookup", async () => {
    let release: (projects: { id: string; name: string }[]) => void = () => {};
    const held = new Promise<{ id: string; name: string }[]>((resolve) => {
      release = resolve;
    });
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: { projects: { list: () => held } },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const linked = store.tasks.createProject({ name: "Webapp", prefix: "WEB", color: "teal" });
    store.tasks.updateProject(linked.id, { linkedBbProjectId: "proj_web" });
    store.tasks.createProject({ name: "API", prefix: "API", color: "orange" });
    const read = async () =>
      new Map(
        tasksRpcContract.listProjects.output
          .parse(await harness.callRpc("listProjects", {}))
          .projects.map((project) => [project.prefix, project]),
      );

    // bb's lookup is held: both local rows still answer, the linked one without a name yet.
    const first = await read();
    expect([...first.keys()].sort()).toEqual(["API", "WEB"]);
    expect(first.get("WEB")?.linkedBbProjectName).toBeNull();
    expect(first.get("API")?.linkedBbProjectName).toBeNull();

    const signalsBefore = harness.realtimeSignals.length;
    release([{ id: "proj_web", name: "webapp" }]);
    await expect
      .poll(() => harness.realtimeSignals.slice(signalsBefore))
      .toEqual([{ channel: "projects:changed", payload: { projectId: null } }]);
    expect((await read()).get("WEB")?.linkedBbProjectName).toBe("webapp");
    // Reads in the same burst share one lookup, and an unchanged name publishes nothing more.
    expect(harness.sdk.callsTo("projects.list")).toHaveLength(1);
    expect(harness.realtimeSignals.slice(signalsBefore)).toHaveLength(1);

    // A new link drops the old link's name until its own is looked up.
    store.tasks.updateProject(linked.id, { linkedBbProjectId: "proj_other" });
    expect(store.tasks.getProject(linked.id)?.linkedBbProjectName).toBeNull();
    await harness.dispose();
  });

  it("lists machines as id/name options from the BB SDK", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        hosts: {
          list: async () => [
            {
              id: "host_primary",
              name: "Sawyer Air",
              status: "connected",
            },
            {
              id: "host_remote",
              name: "Build box",
              status: "disconnected",
            },
          ],
        },
      },
    });
    registerTasksApi(bb, createStore(bb));

    await expect(harness.callRpc("listMachines", {})).resolves.toEqual({
      machines: [
        { id: "host_primary", name: "Sawyer Air" },
        { id: "host_remote", name: "Build box" },
      ],
    });
    await expect(harness.callRpc("listMachines", null)).resolves.toEqual({
      machines: [
        { id: "host_primary", name: "Sawyer Air" },
        { id: "host_remote", name: "Build box" },
      ],
    });
    expect(harness.sdk.callsTo("hosts.list")).toEqual([[], []]);

    await harness.dispose();
  });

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

  it("does not send for notify=false or when no prior agent has replied", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: { threads: { send: async () => undefined } },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      name: "Quiet comments",
      prefix: "QIT",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Avoid loops",
    });
    store.tasks.upsertTaskThread({
      taskId: task.id,
      threadId: "thr_worker",
      presetName: "Default",
      title: "Worker",
      liveStatus: "working",
    });

    const quietResult = tasksRpcContract.createComment.output.parse(
      await harness.callRpc("createComment", {
        taskId: task.id,
        body: "Record this without notifying.",
        notify: false,
      }),
    );
    const { comment: agentComment } = await createComment(bb, store, {
      taskId: task.id,
      source: { kind: "agent", threadId: "thr_worker" },
      authorName: "Worker",
      body: "Reporting progress.",
      notify: true,
      awaitDelivery: true,
    });

    expect(quietResult.comment.notifiedCount).toBe(0);
    expect(agentComment.notifiedCount).toBe(0);
    expect(harness.sdk.callsTo("threads.send")).toEqual([]);
    expect(harness.realtimeSignals.slice(-2)).toEqual([
      {
        channel: "comments:changed",
        payload: { taskId: task.id },
      },
      {
        channel: "comments:changed",
        payload: { taskId: task.id },
      },
    ]);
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

  it("allows an empty comment body only with attachment intent", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      name: "Attachment comments",
      prefix: "ACM",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Attach without text",
    });

    await expect(
      harness.callRpc("createComment", {
        taskId: task.id,
        body: "",
        notify: false,
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });

    await expect(
      harness.callRpc("createComment", {
        taskId: task.id,
        body: "",
        notify: false,
        allowEmptyBody: true,
      }),
    ).resolves.toEqual({
      comment: expect.objectContaining({
        taskId: task.id,
        body: "",
        notifiedCount: 0,
      }),
    });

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

  it("removes attachment blobs when force-deleting a project", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    registerAttachments(bb, store.tasks);
    const project = store.tasks.createProject({
      name: "Project cleanup",
      prefix: "PRJ",
      color: "blue",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Delete project blobs",
    });

    try {
      const upload = await harness.fetchHttp(
        "POST",
        `/attachments/upload?taskId=${task.id}&fileName=project.txt&mime=text%2Fplain`,
        { body: "project blob", headers: { "content-type": "text/plain" } },
      );
      const attachmentId = ((await upload.json()) as { attachmentId: string }).attachmentId;
      const attachment = store.tasks.getAttachment(attachmentId);
      if (!attachment) throw new Error("attachment row was not created");
      const database = bb.storage
        .database()
        .prepare<[], { name: string; file: string }>("PRAGMA database_list")
        .all()
        .find((entry) => entry.name === "main");
      if (!database) throw new Error("test database path is missing");
      const blobDirectory = dirname(join(dirname(database.file), attachment.blobPath));

      await expect(
        harness.callRpc("deleteProject", {
          projectId: project.id,
          force: true,
        }),
      ).resolves.toEqual({ ok: true, deleted: true });
      await expect(stat(blobDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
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
      // BBP-246 review: the sidebar holds a row per preset before the presets load.
      presetCount: store.tasks.listPresets().length,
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

  it("resolves task keys case-insensitively and degrades bad keys to null", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    // The only test here without a closing dispose; disposing removes the fake host's storage dir.
    onTestFinished(() => harness.dispose());
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({
      name: "Plugin",
      prefix: "PLUG",
      color: "blue",
    });
    const label = store.tasks.createLabel({
      projectId: project.id,
      name: "Backend",
      color: "green",
    });
    const task = store.tasks.createTask({
      projectId: project.id,
      title: "Ship task embeds",
    });
    store.tasks.addTaskLabel(task.id, label.id);

    const found = tasksRpcContract.getTaskByKey.output.parse(
      await harness.callRpc("getTaskByKey", { taskKey: task.key }),
    );
    expect(found.task).toMatchObject({
      id: task.id,
      key: task.key,
      labelIds: [label.id],
    });
    // BBP-246 review: a task brings its labels' names and colours, so its chips draw with it.
    const chip = { id: label.id, name: "Backend", color: label.color };
    expect(found.task?.labels).toEqual([chip]);
    const listed = tasksRpcContract.listTasks.output.parse(
      await harness.callRpc("listTasks", { projectId: project.id }),
    );
    expect(listed.tasks.find(({ id }) => id === task.id)?.labels).toEqual([chip]);

    const caseInsensitive = tasksRpcContract.getTaskByKey.output.parse(
      await harness.callRpc("getTaskByKey", {
        taskKey: task.key.toLowerCase(),
      }),
    );
    expect(caseInsensitive.task?.id).toBe(task.id);

    for (const taskKey of ["PLUG-999", "NOPE-1", "not a key", "PLUG-"]) {
      const missing = tasksRpcContract.getTaskByKey.output.parse(
        await harness.callRpc("getTaskByKey", { taskKey }),
      );
      expect(missing.task).toBeNull();
    }
  });

  it("returns a typed error when a task would exceed one sub-task level", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    registerTasksApi(bb, createStore(bb));

    const projectResult = tasksRpcContract.createProject.output.parse(
      await harness.callRpc("createProject", {
        name: "Depth",
        prefix: "DEP",
        color: "purple",
      }),
    );
    const parentResult = tasksRpcContract.createTask.output.parse(
      await harness.callRpc("createTask", {
        projectId: projectResult.project.id,
        title: "Parent",
      }),
    );
    if (!parentResult.ok) throw new Error(parentResult.error.message);
    const childResult = tasksRpcContract.createTask.output.parse(
      await harness.callRpc("createTask", {
        projectId: projectResult.project.id,
        title: "Child",
        parentTaskId: parentResult.task.id,
      }),
    );
    if (!childResult.ok) throw new Error(childResult.error.message);

    await expect(
      harness.callRpc("createTask", {
        projectId: projectResult.project.id,
        title: "Grandchild",
        parentTaskId: childResult.task.id,
      }),
    ).resolves.toEqual({
      ok: false,
      error: {
        code: "subtask_depth_exceeded",
        message: "Tasks support at most one level of sub-tasks",
      },
    });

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
  it("lists a thread's task links and every task's live links in one read each", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "Links", prefix: "LNK", color: "blue" });
    const first = store.tasks.createTask({ projectId: project.id, title: "First" });
    const second = store.tasks.createTask({ projectId: project.id, title: "Second" });
    const unrelated = store.tasks.createTask({ projectId: project.id, title: "Unrelated" });
    for (const [taskId, threadId, liveStatus] of [
      [first.id, "thr_worker000", "working"],
      [second.id, "thr_worker000", "completed"],
      [unrelated.id, "thr_other0000", "starting"],
    ] as const) {
      store.tasks.upsertTaskThread({
        taskId,
        threadId,
        presetName: "Default",
        title: threadId,
        liveStatus,
      });
    }

    const byThread = tasksRpcContract.listTaskThreadsByThread.output.parse(
      await harness.callRpc("listTaskThreadsByThread", { threadId: "thr_worker000" }),
    );
    expect(byThread.taskThreads.map((link) => link.taskId).sort()).toEqual(
      [first.id, second.id].sort(),
    );
    await expect(
      harness.callRpc("listTaskThreadsByThread", { threadId: "thr_none00000" }),
    ).resolves.toEqual({ taskThreads: [] });

    const active = tasksRpcContract.listActiveTaskThreads.output.parse(
      await harness.callRpc("listActiveTaskThreads", null),
    );
    expect(active.taskThreads.map((link) => link.taskId).sort()).toEqual(
      [first.id, unrelated.id].sort(),
    );

    await harness.dispose();
  });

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

  it("reports every thread's pull request unavailable when Source Control can't answer", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: {
          callRpc: async () => {
            throw new Error("Plugin source-control is disabled");
          },
        },
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const task = taskWithThreads(store, ["thr_alpha0000"]);

    await expect(harness.callRpc("listTaskPullRequests", { taskId: task.id })).resolves.toEqual({
      pullRequests: [],
      unavailableThreadIds: ["thr_alpha0000"],
    });

    await harness.dispose();
  });

  it("asks Source Control to re-read threads whose GitHub read is missing or old, once each", async () => {
    const old = { state: "read", at: 1 };
    const rows: Record<string, unknown> = {
      // Merged is final; a fresh read needs nothing; no GitHub, nothing to find.
      thr_merged000: changeRow(prRow({ number: 1, state: "merged" }), old),
      thr_fresh0000: changeRow(prRow({ number: 4, state: "draft" })),
      thr_no_github: changeRow(null, { state: "unsupported" }),
      thr_no_repo00: { state: "none" },
      // Read over a minute ago: no PR yet, closed, and open all ask again.
      thr_no_pr_old: changeRow(null, old),
      thr_closed000: changeRow(prRow({ number: 7, state: "closed" }), old),
      thr_opened000: changeRow(prRow({ number: 3, state: "open" }), old),
      // Never read: the thread, or only its GitHub pull request.
      thr_unread000: { state: "pending" },
      thr_no_forge0: changeRow(null, { state: "unread" }),
      thr_asleep000: { state: "pending" },
      thr_broken000: { state: "pending" },
    };
    const refreshed: string[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: sourceControlRpc({
          status: (threadId) => rows[threadId],
          refresh: (threadId) => {
            refreshed.push(threadId);
            const now = { state: "read", at: Date.now() };
            const reread: Record<string, unknown> = {
              thr_no_pr_old: changeRow(prRow({ number: 8, title: "Opened since" }), now),
              thr_closed000: changeRow(prRow({ number: 7, state: "open" }), now),
              thr_opened000: changeRow(prRow({ number: 3, state: "merged" }), now),
              thr_unread000: changeRow(prRow({ number: 2 }), now),
              thr_no_forge0: changeRow(null, now),
            };
            if (threadId in reread) rows[threadId] = reread[threadId];
            if (threadId === "thr_broken000") throw new Error("host timed out");
            // thr_asleep000 stays pending: its host never answered.
          },
        }),
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const task = taskWithThreads(store, Object.keys(rows));

    const result = tasksRpcContract.listTaskPullRequests.output.parse(
      await harness.callRpc("listTaskPullRequests", { taskId: task.id }),
    );

    const stale = [
      "thr_asleep000",
      "thr_broken000",
      "thr_closed000",
      "thr_no_forge0",
      "thr_no_pr_old",
      "thr_opened000",
      "thr_unread000",
    ];
    expect([...refreshed].sort()).toEqual(stale);
    expect(result.pullRequests.map((pr) => [pr.number, pr.state, pr.threadIds])).toEqual(
      expect.arrayContaining([
        [1, "merged", ["thr_merged000"]],
        [2, "open", ["thr_unread000"]],
        [3, "merged", ["thr_opened000"]],
        [4, "draft", ["thr_fresh0000"]],
        [7, "open", ["thr_closed000"]],
        [8, "open", ["thr_no_pr_old"]],
      ]),
    );
    expect(result.pullRequests).toHaveLength(6);
    expect([...result.unavailableThreadIds].sort()).toEqual(["thr_asleep000", "thr_broken000"]);
    expect(statusReads(harness)).toEqual([Object.keys(rows).sort(), stale]);

    await harness.dispose();
  });

  it("refreshes a healthy thread while other hosts are still asleep", async () => {
    const rows: Record<string, unknown> = Object.fromEntries(
      // Attached first, so it is listed, and queued, last.
      ["thr_healthy00", "thr_asleep_a0", "thr_asleep_b0", "thr_asleep_c0", "thr_asleep_d0"].map(
        (threadId) => [threadId, { state: "pending" }],
      ),
    );
    let healthyAnswered!: () => void;
    const healthy = new Promise<void>((resolve) => (healthyAnswered = resolve));
    const signals: AbortSignal[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: {
          async callRpc<TOutput>(args: {
            method: string;
            input?: unknown;
            signal?: AbortSignal;
            outputSchema: { parse(value: unknown): TOutput };
          }): Promise<TOutput> {
            if (args.method === "statusForThread") {
              const { keys } = args.input as { keys: string[] };
              return args.outputSchema.parse(Object.fromEntries(keys.map((k) => [k, rows[k]])));
            }
            const { threadId } = args.input as { threadId: string };
            signals.push(args.signal!);
            if (threadId === "thr_healthy00") {
              rows[threadId] = changeRow(prRow({ number: 42 }));
              healthyAnswered();
              return args.outputSchema.parse({ ok: true });
            }
            // The sleeping hosts answer only once the healthy one has.
            await healthy;
            return args.outputSchema.parse({ ok: true });
          },
        },
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const task = taskWithThreads(store, Object.keys(rows));

    const result = tasksRpcContract.listTaskPullRequests.output.parse(
      await harness.callRpc("listTaskPullRequests", { taskId: task.id }),
    );

    expect(result.pullRequests.map((pr) => [pr.number, pr.threadIds])).toEqual([
      [42, ["thr_healthy00"]],
    ]);
    // Each refresh has a deadline of its own, not one shared by the read.
    expect(new Set(signals).size).toBe(5);
    await harness.dispose();
  }, 5_000);

  it("starts no refresh after the read's time budget", async () => {
    const threadIds = Array.from({ length: 10 }, (_, i) => `thr_late${String(i).padStart(5, "0")}`);
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const refreshed: string[] = [];
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: sourceControlRpc({
          status: () => ({ state: "pending" }),
          refresh: (threadId) => {
            refreshed.push(threadId);
            // Time passes while the host answers, after every free slot has started.
            queueMicrotask(() => (clock += 21_000));
          },
        }),
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const task = taskWithThreads(store, threadIds);

    try {
      const result = tasksRpcContract.listTaskPullRequests.output.parse(
        await harness.callRpc("listTaskPullRequests", { taskId: task.id }),
      );
      // Eight start at once; the two still queued once time is up never start.
      expect(refreshed).toHaveLength(8);
      expect(result.unavailableThreadIds).toHaveLength(10);
    } finally {
      now.mockRestore();
      await harness.dispose();
    }
  });

  it("reads Source Control in batches of 200 threads", async () => {
    const threadIds = Array.from(
      { length: 201 },
      (_, index) => `thr_bulk${String(index).padStart(5, "0")}`,
    );
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: { plugins: sourceControlRpc({ status: () => changeRow(null) }) },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const task = taskWithThreads(store, threadIds);

    await expect(harness.callRpc("listTaskPullRequests", { taskId: task.id })).resolves.toEqual({
      pullRequests: [],
      unavailableThreadIds: [],
    });
    expect(statusReads(harness).map((keys) => keys.length)).toEqual([200, 1]);
    expect(statusReads(harness).flat().sort()).toEqual(threadIds);

    await harness.dispose();
  });

  it("skips refreshThread for archived and completed task threads while keeping stored PRs", async () => {
    const refreshed: string[] = [];
    const staleForge = { state: "read", at: Date.now() - 120_000 };
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: sourceControlRpc({
          status: (threadId) => {
            if (threadId === "thr_active000") return changeRow(prRow({ number: 11 }), staleForge);
            if (threadId === "thr_archived0") return changeRow(prRow({ number: 12 }), staleForge);
            return changeRow(prRow({ number: 13 }), staleForge);
          },
          refresh: (threadId) => {
            refreshed.push(threadId);
          },
        }),
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const project = store.tasks.createProject({ name: "PR", prefix: "PR", color: "blue" });
    const task = store.tasks.createTask({ projectId: project.id, title: "Skip old threads" });
    store.tasks.upsertTaskThread({
      taskId: task.id,
      threadId: "thr_active000",
      presetName: "Default",
      title: "Active",
      liveStatus: "working",
    });
    store.tasks.upsertTaskThread({
      taskId: task.id,
      threadId: "thr_archived0",
      presetName: "Default",
      title: "Archived",
      liveStatus: "archived",
    });
    store.tasks.upsertTaskThread({
      taskId: task.id,
      threadId: "thr_complete0",
      presetName: "Default",
      title: "Completed",
      liveStatus: "completed",
    });

    const result = tasksRpcContract.listTaskPullRequests.output.parse(
      await harness.callRpc("listTaskPullRequests", { taskId: task.id }),
    );

    expect(refreshed).toEqual(["thr_active000"]);
    expect(result.pullRequests.map((pr) => pr.number).sort((a, b) => a - b)).toEqual([11, 12, 13]);
    await harness.dispose();
  });

  it("coalesces concurrent in-flight refreshThread calls for the same threadId", async () => {
    let resolveRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      resolveRefresh = resolve;
    });
    let refreshCalls = 0;
    const staleForge = { state: "read", at: Date.now() - 120_000 };
    const { bb, harness } = createFakePluginHost({
      pluginId: "tasks",
      sdk: {
        plugins: {
          async callRpc<TOutput>(args: {
            pluginId: string;
            method: string;
            input?: unknown;
            outputSchema: { parse(value: unknown): TOutput };
          }): Promise<TOutput> {
            if (args.method === "refreshThread") {
              refreshCalls += 1;
              await refreshGate;
              return args.outputSchema.parse({ ok: true });
            }
            const { keys } = args.input as { keys: string[] };
            return args.outputSchema.parse(
              Object.fromEntries(
                keys.map((key) => [key, changeRow(prRow({ number: 99 }), staleForge)]),
              ),
            );
          },
        },
      },
    });
    const store = createStore(bb);
    registerTasksApi(bb, store);
    const task = taskWithThreads(store, ["thr_shared000"]);

    const first = harness.callRpc("listTaskPullRequests", { taskId: task.id });
    const second = harness.callRpc("listTaskPullRequests", { taskId: task.id });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refreshCalls).toBe(1);

    resolveRefresh();
    await Promise.all([first, second]);
    expect(refreshCalls).toBe(1);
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

  it("detaches a sub-task moved on its own and lets live keys win over aliases", async () => {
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
    const parent = store.tasks.createTask({
      projectId: ops.id,
      title: "Parent",
    });
    const child = store.tasks.createTask({
      projectId: ops.id,
      title: "Child",
      parentTaskId: parent.id,
    });

    const moved = tasksRpcContract.moveTaskToProject.output.parse(
      await harness.callRpc("moveTaskToProject", {
        taskId: child.id,
        projectId: home.id,
      }),
    );
    expect(moved).toMatchObject({
      ok: true,
      task: { key: "HOME-1", parentTaskId: null },
    });
    expect(store.tasks.listSubtasks(parent.id)).toEqual([]);

    const signalsBeforeNoop = harness.realtimeSignals.length;
    const noop = tasksRpcContract.moveTaskToProject.output.parse(
      await harness.callRpc("moveTaskToProject", {
        taskId: child.id,
        projectId: home.id,
      }),
    );
    expect(noop).toMatchObject({ ok: true, task: { key: "HOME-1" } });
    expect(harness.realtimeSignals).toHaveLength(signalsBeforeNoop);

    store.tasks.updateProject(ops.id, { prefix: "OPX" });
    const reused = store.tasks.createProject({
      name: "New ops",
      prefix: "OPS",
      color: "blue",
    });
    store.tasks.createTask({ projectId: reused.id, title: "Fresh one" });
    const fresh = store.tasks.createTask({
      projectId: reused.id,
      title: "Fresh two",
    });
    expect(store.tasks.getTaskByKey("OPS-2")?.id).toBe(fresh.id);

    const back = tasksRpcContract.moveTaskToProject.output.parse(
      await harness.callRpc("moveTaskToProject", {
        taskId: child.id,
        projectId: reused.id,
      }),
    );
    expect(back).toMatchObject({ ok: true, task: { key: "OPS-3" } });
    expect(store.tasks.getTaskByKey("HOME-1")?.id).toBe(child.id);
    expect(store.tasks.getTaskByKey("OPS-2")?.id).toBe(fresh.id);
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
