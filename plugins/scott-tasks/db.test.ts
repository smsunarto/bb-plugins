import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vite-plus/test";
import { createTasksStore, type CreatePresetInput } from "./db";

function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "tasks-db-test" });
  const db = bb.storage.database();
  return { db, harness, store: createTasksStore(db) };
}

function createProject(store: ReturnType<typeof createTasksStore>, prefix: string) {
  return store.createProject({
    name: `${prefix} project`,
    prefix,
    color: "blue",
  });
}

describe("tasks storage", () => {
  it("initializes its versioned schema idempotently", async () => {
    const { db, harness } = setup();
    try {
      createTasksStore(db);
      expect(
        db.prepare<[], { count: number }>("SELECT COUNT(*) AS count FROM schema_version").get()
          ?.count,
      ).toBe(16);
    } finally {
      await harness.dispose();
    }
  });

  it("migrates existing presets to the project-default environment", async () => {
    const { db, harness } = setup();
    try {
      db.exec(`
        DELETE FROM schema_version WHERE version IN (3, 6);
        DROP TABLE presets;
        CREATE TABLE presets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL UNIQUE COLLATE NOCASE,
          provider_id TEXT NOT NULL,
          model_id TEXT NOT NULL,
          reasoning_level TEXT NOT NULL,
          permission_mode TEXT NOT NULL,
          instructions TEXT NOT NULL,
          builtin INTEGER NOT NULL DEFAULT 0 CHECK (builtin IN (0, 1)),
          created_at TEXT NOT NULL
        );
        INSERT INTO presets (
          id, name, provider_id, model_id, reasoning_level, permission_mode,
          instructions, builtin, created_at
        ) VALUES (
          '01J00000000000000000000000', 'Legacy', 'codex', 'gpt-5', 'high',
          'full', '', 0, '2026-07-15T00:00:00.000Z'
        );
      `);

      const migrated = createTasksStore(db).getPreset("01J00000000000000000000000");

      expect(migrated).toMatchObject({
        environmentKind: "project-default",
        baseBranch: null,
        machineId: null,
        serviceTier: null,
      });
    } finally {
      await harness.dispose();
    }
  });

  it("migrates retired preset permission modes to Accept Edits", async () => {
    const { db, harness } = setup();
    try {
      db.exec(`
        DELETE FROM schema_version WHERE version = 5;
        INSERT INTO presets (
          id, name, provider_id, model_id, reasoning_level, permission_mode,
          instructions, builtin, created_at
        ) VALUES
          (
            '01J00000000000000000000001', 'Legacy readonly', 'codex',
            'gpt-5', 'high', 'readonly', '', 0,
            '2026-07-15T00:00:00.000Z'
          ),
          (
            '01J00000000000000000000002', 'Legacy workspace', 'codex',
            'gpt-5', 'high', 'workspace-write', '', 0,
            '2026-07-15T00:00:00.000Z'
          );
      `);

      const modes = createTasksStore(db)
        .listPresets()
        .filter((preset) => preset.name.startsWith("Legacy "))
        .map((preset) => preset.permissionMode);

      expect(modes).toEqual(["accept-edits", "accept-edits"]);
    } finally {
      await harness.dispose();
    }
  });

  it("normalizes legacy image flags to the safe raster MIME allowlist", async () => {
    const { db, harness, store } = setup();
    try {
      const project = createProject(store, "IMG");
      const task = store.createTask({
        projectId: project.id,
        title: "Legacy attachment",
      });
      const svg = store.createAttachment({
        owner: { kind: "task", taskId: task.id },
        fileName: "active.svg",
        mime: "image/svg+xml",
        sizeBytes: 1,
        blobPath: "blobs/svg/active.svg",
        isImage: true,
      });
      const png = store.createAttachment({
        owner: { kind: "task", taskId: task.id },
        fileName: "safe.png",
        mime: "image/png",
        sizeBytes: 1,
        blobPath: "blobs/png/safe.png",
        isImage: false,
      });
      db.prepare("DELETE FROM schema_version WHERE version = 2").run();

      createTasksStore(db);

      expect(store.getAttachment(svg.id)?.isImage).toBe(false);
      expect(store.getAttachment(png.id)?.isImage).toBe(true);
    } finally {
      await harness.dispose();
    }
  });
});

describe("tasks storage: comments and threads", () => {
  it("normalizes legacy comment rows onto one source each and keeps their attachments", async () => {
    const { db, harness, store } = setup();
    try {
      const project = createProject(store, "LEG");
      const task = store.createTask({ projectId: project.id, title: "Task" });
      // Rebuild the comments table at its version 1 shape, which admitted these rows.
      db.pragma("foreign_keys = OFF");
      db.exec("DROP TABLE comments; DELETE FROM schema_version WHERE version = 1");
      createTasksStore(db);
      const insert = db.prepare<[string, string, string, string | null, string | null, string]>(
        `
        INSERT INTO comments (id, task_id, kind, author_name, preset_name, thread_id, body, notified_count, created_at)
        VALUES (?, ?, ?, 'Legacy', ?, ?, ?, 0, '2026-07-15T09:00:00.000Z')
      `,
      );
      const unlinked = "01H00000000000000000000011";
      insert.run(unlinked, task.id, "agent", null, null, "Unlinked reply");
      insert.run("01H00000000000000000000012", task.id, "system", "Default", null, "Half dispatch");
      insert.run("01H00000000000000000000013", task.id, "agent", "Default", "thr_linked", "Reply");
      insert.run("01H00000000000000000000014", task.id, "user", null, "thr_stray", "Note");
      db.prepare<[string]>(
        `
        INSERT INTO attachments (id, task_id, comment_id, file_name, mime, size_bytes, blob_path, is_image, created_at)
        VALUES ('01H00000000000000000000021', NULL, ?, 'note.txt', 'text/plain', 1, 'blobs/note.txt', 0, '2026-07-15T09:00:00.000Z')
      `,
      ).run(unlinked);
      db.prepare("DELETE FROM schema_version WHERE version = 8").run();

      createTasksStore(db);

      expect(store.listComments(task.id).map((comment) => [comment.body, comment.source])).toEqual([
        ["Unlinked reply", { kind: "user" }],
        ["Half dispatch", { kind: "system", origin: null }],
        ["Reply", { kind: "agent", threadId: "thr_linked" }],
        ["Note", { kind: "user" }],
      ]);
      expect(store.getLatestAgentComment(task.id, null)).toMatchObject({
        body: "Reply",
        source: { kind: "agent", threadId: "thr_linked" },
      });
      expect(
        store.listAttachmentsForComment(unlinked).map((attachment) => attachment.owner),
      ).toEqual([{ kind: "comment", commentId: unlinked }]);
      expect(db.pragma("foreign_key_check")).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  it("rejects duplicate preset names", async () => {
    const { harness, store } = setup();
    try {
      const preset: CreatePresetInput = {
        name: "Default",
        providerId: "openai",
        modelId: "gpt-5",
        reasoningLevel: "high",
        serviceTier: null,
        permissionMode: "accept-edits",
        environmentKind: "project-default",
        baseBranch: null,
        machineId: null,
        instructions: "Work the task.",
      };
      store.createPreset(preset);
      expect(() => store.createPreset(preset)).toThrow(/UNIQUE constraint failed: presets.name/);
    } finally {
      await harness.dispose();
    }
  });
});
