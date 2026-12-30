import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it } from "vite-plus/test";
import { createTasksStore } from "../db";
import { attachmentDownloadUrl, MAX_ATTACHMENT_SIZE_BYTES } from "../shared/attachments";
import {
  deleteAttachmentById,
  recordStoredImageSizes,
  registerAttachments,
  sizeMarkdownImages,
} from ".";

function setup(options?: Parameters<typeof registerAttachments>[2]) {
  const { bb, harness } = createFakePluginHost({ pluginId: "tasks" });
  const db = bb.storage.database();
  const store = createTasksStore(db);
  const project = store.createProject({
    name: "Attachments",
    prefix: "ATT",
    color: "blue",
  });
  const task = store.createTask({
    projectId: project.id,
    title: "Attachment owner",
  });
  registerAttachments(bb, store, options);
  const database = db
    .prepare<[], { name: string; file: string }>("PRAGMA database_list")
    .all()
    .find((entry) => entry.name === "main");
  if (!database) throw new Error("test database path is missing");
  return { bb, harness, store, task, root: dirname(database.file) };
}

async function upload(
  harness: ReturnType<typeof setup>["harness"],
  taskId: string,
  body: BodyInit,
  fileName = "image.png",
  mime = "image/png",
) {
  const query = new URLSearchParams({ taskId, fileName, mime });
  return harness.fetchHttp("POST", `/attachments/upload?${query}`, {
    body,
    headers: { "content-type": mime },
  });
}

function pngHeader(width: number, height: number): Buffer {
  const header = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
  header.write("IHDR", 12, "ascii");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return header;
}

/** An image row as uploads made it before they recorded sizes; without `bytes`, its blob is missing. */
async function legacyImage(
  store: ReturnType<typeof setup>["store"],
  root: string,
  taskId: string,
  fileName: string,
  bytes?: Buffer,
) {
  const directory = join("blobs", `legacy-${fileName}`);
  // The blob is on disk before its row, as an upload leaves it.
  if (bytes) {
    await mkdir(join(root, directory), { recursive: true });
    await writeFile(join(root, directory, fileName), bytes);
  }
  return store.createAttachment({
    owner: { kind: "task", taskId },
    fileName,
    mime: "image/png",
    sizeBytes: bytes?.length ?? 1,
    blobPath: join(directory, fileName),
    isImage: true,
  });
}

/** Let registerAttachments' load-time pass finish, so a test's own passes do not race it. */
async function settleLoadPass(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Set rows' creation time, so their order does not hang on rows made in the same millisecond. */
function backdate(bb: ReturnType<typeof setup>["bb"], ids: readonly string[], at: string) {
  const update = bb.storage
    .database()
    .prepare<[string, string]>("UPDATE attachments SET created_at = ? WHERE id = ?");
  for (const id of ids) update.run(at, id);
}

describe("task attachments", () => {
  it("uploads a raw body into the plugin blob directory and creates its row", async () => {
    const { harness, root, store, task } = setup();
    try {
      const response = await upload(
        harness,
        task.id,
        new TextEncoder().encode("png bytes"),
        "../../unsafe.png",
      );
      expect(response.status).toBe(201);
      const result = (await response.json()) as {
        attachmentId: string;
        url: string;
      };
      const attachment = store.getAttachment(result.attachmentId);

      expect(result.url).toBe(attachmentDownloadUrl(result.attachmentId));
      expect(attachment).toMatchObject({
        owner: { kind: "task", taskId: task.id },
        fileName: "unsafe.png",
        mime: "image/png",
        sizeBytes: 9,
        isImage: true,
      });
      expect(attachment?.blobPath).toBe(join("blobs", result.attachmentId, "unsafe.png"));
      if (!attachment) throw new Error("attachment row was not created");
      expect(await readFile(join(root, attachment.blobPath), "utf8")).toBe("png bytes");
      expect(harness.realtimeSignals).toEqual([
        {
          channel: "tasks:changed",
          payload: { taskId: task.id, projectId: task.projectId },
        },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("rejects bodies larger than 25 MB without creating a row", async () => {
    const { harness, store, task } = setup();
    try {
      const response = await upload(
        harness,
        task.id,
        new Uint8Array(MAX_ATTACHMENT_SIZE_BYTES + 1),
      );

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toEqual({
        error: "attachment exceeds the 25 MB limit",
      });
      expect(store.listAttachmentsForTask(task.id)).toEqual([]);
    } finally {
      await harness.dispose();
    }
  });

  it("requires exactly one task or comment owner", async () => {
    const { harness, task } = setup();
    try {
      const noOwner = await harness.fetchHttp(
        "POST",
        "/attachments/upload?fileName=a.txt&mime=text%2Fplain",
        { body: "hello", headers: { "content-type": "text/plain" } },
      );
      const twoOwners = await harness.fetchHttp(
        "POST",
        `/attachments/upload?taskId=${task.id}&commentId=comment&fileName=a.txt&mime=text%2Fplain`,
        { body: "hello", headers: { "content-type": "text/plain" } },
      );

      expect(noOwner.status).toBe(400);
      expect(twoOwners.status).toBe(400);
      await expect(noOwner.json()).resolves.toEqual({
        error: "exactly one of taskId or commentId is required",
      });
      await expect(twoOwners.json()).resolves.toEqual({
        error: "exactly one of taskId or commentId is required",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("downloads with image-aware headers", async () => {
    const { harness, task } = setup();
    try {
      const uploaded = await upload(harness, task.id, new TextEncoder().encode("image"));
      const { attachmentId } = (await uploaded.json()) as {
        attachmentId: string;
      };
      const response = await harness.fetchHttp(
        "GET",
        `/attachments/download?attachmentId=${attachmentId}`,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(response.headers.get("content-disposition")).toBe(
        `inline; filename="image.png"; filename*=UTF-8''image.png`,
      );
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      await expect(response.text()).resolves.toBe("image");
    } finally {
      await harness.dispose();
    }
  });

  it("downloads a non-Latin-1 file name with an ASCII fallback in filename= (issue #1621)", async () => {
    const { harness, store, task } = setup();
    try {
      const emDashName = "report \u2014 final.txt";
      const uploaded = await upload(
        harness,
        task.id,
        new TextEncoder().encode("hello"),
        emDashName,
        "text/plain",
      );
      expect(uploaded.status).toBe(201);
      const { attachmentId } = (await uploaded.json()) as {
        attachmentId: string;
      };
      expect(store.getAttachment(attachmentId)?.fileName).toBe(emDashName);

      const response = await harness.fetchHttp(
        "GET",
        `/attachments/download?attachmentId=${attachmentId}`,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-disposition")).toBe(
        `attachment; filename="report - final.txt"; filename*=UTF-8''report%20%E2%80%94%20final.txt`,
      );
      await expect(response.text()).resolves.toBe("hello");
    } finally {
      await harness.dispose();
    }
  });

  it("percent-encodes every non attr-char in filename* (RFC 5987)", async () => {
    const { harness, task } = setup();
    try {
      const name = "\u5831\u544a (final)'.txt";
      const uploaded = await upload(
        harness,
        task.id,
        new TextEncoder().encode("hello"),
        name,
        "text/plain",
      );
      const { attachmentId } = (await uploaded.json()) as {
        attachmentId: string;
      };
      const response = await harness.fetchHttp(
        "GET",
        `/attachments/download?attachmentId=${attachmentId}`,
      );

      expect(response.status).toBe(200);
      const disposition = response.headers.get("content-disposition");
      expect(disposition).toBe(
        `attachment; filename="-- (final)'.txt"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%20%28final%29%27.txt`,
      );
      const extValue = disposition?.split("filename*=UTF-8''")[1] ?? "";
      expect(extValue).toMatch(/^(?:[A-Za-z0-9!#$&+\-.^_`|~]|%[0-9A-F]{2})*$/);
      expect(decodeURIComponent(extValue)).toBe(name);
    } finally {
      await harness.dispose();
    }
  });

  it("strips Unicode bidirectional controls that could spoof the extension", async () => {
    const { harness, store, task } = setup();
    try {
      const uploaded = await upload(
        harness,
        task.id,
        new TextEncoder().encode("hello"),
        "photo\u202egnp.exe",
        "application/octet-stream",
      );
      const { attachmentId } = (await uploaded.json()) as {
        attachmentId: string;
      };
      expect(store.getAttachment(attachmentId)?.fileName).toBe("photo_gnp.exe");
      const response = await harness.fetchHttp(
        "GET",
        `/attachments/download?attachmentId=${attachmentId}`,
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-disposition")).toBe(
        `attachment; filename="photo_gnp.exe"; filename*=UTF-8''photo_gnp.exe`,
      );
    } finally {
      await harness.dispose();
    }
  });

  it("forces SVG downloads and never marks them as embeddable images", async () => {
    const { harness, store, task } = setup();
    try {
      const uploaded = await upload(
        harness,
        task.id,
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        "active.svg",
        "image/svg+xml",
      );
      const { attachmentId } = (await uploaded.json()) as {
        attachmentId: string;
      };

      expect(store.getAttachment(attachmentId)).toMatchObject({
        mime: "image/svg+xml",
        isImage: false,
      });

      const downloaded = await harness.fetchHttp(
        "GET",
        `/attachments/download?attachmentId=${attachmentId}`,
      );
      expect(downloaded.status).toBe(200);
      expect(downloaded.headers.get("content-disposition")).toBe(
        `attachment; filename="active.svg"; filename*=UTF-8''active.svg`,
      );
      expect(downloaded.headers.get("x-content-type-options")).toBe("nosniff");
    } finally {
      await harness.dispose();
    }
  });

  it("deletes both the attachment row and blob directory", async () => {
    const { harness, root, store, task } = setup();
    try {
      const uploaded = await upload(harness, task.id, "document", "note.txt", "text/plain");
      const { attachmentId } = (await uploaded.json()) as {
        attachmentId: string;
      };
      const attachment = store.getAttachment(attachmentId);
      if (!attachment) throw new Error("attachment row was not created");
      const blobDirectory = dirname(join(root, attachment.blobPath));

      const response = await harness.fetchHttp(
        "DELETE",
        `/attachments/delete?attachmentId=${attachmentId}`,
        { headers: { "content-type": "application/json" } },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ deleted: true });
      expect(store.getAttachment(attachmentId)).toBeUndefined();
      await expect(stat(blobDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(harness.realtimeSignals).toEqual([
        {
          channel: "tasks:changed",
          payload: { taskId: task.id, projectId: task.projectId },
        },
        {
          channel: "tasks:changed",
          payload: { taskId: task.id, projectId: task.projectId },
        },
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("deleteAttachmentById removes the row and blob and returns the attachment", async () => {
    const { bb, harness, root, store, task } = setup();
    try {
      const uploaded = await upload(harness, task.id, "document", "note.txt", "text/plain");
      const { attachmentId } = (await uploaded.json()) as {
        attachmentId: string;
      };
      const attachment = store.getAttachment(attachmentId);
      if (!attachment) throw new Error("attachment row was not created");
      const blobDirectory = dirname(join(root, attachment.blobPath));

      const deleted = await deleteAttachmentById(bb, store, attachmentId);
      expect(deleted).toMatchObject({ id: attachmentId });
      expect(store.getAttachment(attachmentId)).toBeUndefined();
      await expect(stat(blobDirectory)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await harness.dispose();
    }
  });

  it("keeps the row and blob reachable and publishes nothing when cleanup fails", async () => {
    const { harness, root, store, task } = setup({
      removeBlobs: async () => {
        throw new Error("simulated rm failure");
      },
    });
    try {
      const uploaded = await upload(harness, task.id, "image");
      const { attachmentId } = (await uploaded.json()) as {
        attachmentId: string;
      };
      const attachment = store.getAttachment(attachmentId);
      if (!attachment) throw new Error("attachment row was not created");
      const description = `![diagram](${attachmentDownloadUrl(attachmentId)})`;
      store.updateTask(task.id, { description });
      const signalsBeforeDelete = harness.realtimeSignals.length;

      const response = await harness.fetchHttp(
        "DELETE",
        `/attachments/delete?attachmentId=${attachmentId}&removeDescriptionReferences=true`,
        { headers: { "content-type": "application/json" } },
      );

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({
        error: "Failed to remove attachment blob: image.png",
      });
      expect(store.getAttachment(attachmentId)).toEqual(attachment);
      expect(store.getTask(task.id)?.description).toBe(description);
      await expect(readFile(join(root, attachment.blobPath), "utf8")).resolves.toBe("image");
      expect(harness.realtimeSignals).toHaveLength(signalsBeforeDelete);
    } finally {
      await harness.dispose();
    }
  });

  it("rejects deletion when the saved task description references the attachment", async () => {
    const { harness, root, store, task } = setup();
    try {
      const uploaded = await upload(harness, task.id, "image");
      const { attachmentId } = (await uploaded.json()) as {
        attachmentId: string;
      };
      const attachment = store.getAttachment(attachmentId);
      if (!attachment) throw new Error("attachment row was not created");
      store.updateTask(task.id, {
        description: `![diagram](${attachmentDownloadUrl(attachmentId)})`,
      });
      const signalsBeforeDelete = harness.realtimeSignals.length;

      const response = await harness.fetchHttp(
        "DELETE",
        `/attachments/delete?attachmentId=${attachmentId}`,
        { headers: { "content-type": "application/json" } },
      );

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toEqual({
        error:
          'Attachment "image.png" is used in the task description. Remove it from the description before deleting the attachment.',
      });
      expect(store.getAttachment(attachmentId)).toEqual(attachment);
      await expect(readFile(join(root, attachment.blobPath), "utf8")).resolves.toBe("image");
      expect(harness.realtimeSignals).toHaveLength(signalsBeforeDelete);

      const confirmed = await harness.fetchHttp(
        "DELETE",
        `/attachments/delete?attachmentId=${attachmentId}&removeDescriptionReferences=true`,
        { headers: { "content-type": "application/json" } },
      );
      expect(confirmed.status).toBe(200);
      expect(store.getAttachment(attachmentId)).toBeUndefined();
      expect(store.getTask(task.id)?.description).toBe("");
      await expect(stat(dirname(join(root, attachment.blobPath)))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(harness.realtimeSignals).toHaveLength(signalsBeforeDelete + 1);
    } finally {
      await harness.dispose();
    }
  });

  it("deleteAttachmentById is a safe no-op for an unknown id", async () => {
    const { bb, harness, store } = setup();
    try {
      await expect(
        deleteAttachmentById(bb, store, "01JZZZZZZZZZZZZZZZZZZZZZZZ"),
      ).resolves.toBeNull();
    } finally {
      await harness.dispose();
    }
  });

  // BBP-246 review: sizes are recorded once, off the request path, for images uploaded before
  // uploads recorded them; reads then never open a blob.
  it("records the sizes of earlier images once and marks unsupported headers", async () => {
    const { harness, root, store, task } = setup();
    try {
      const legacy = await legacyImage(store, root, task.id, "old.png", pngHeader(320, 200));
      const unsupported = await legacyImage(store, root, task.id, "odd.png", Buffer.from("text"));
      // The background pass from registerAttachments may already have run.
      await recordStoredImageSizes(store, root);

      expect(store.attachmentImageSizes([legacy.id, unsupported.id, legacy.id])).toEqual(
        new Map([[legacy.id, { width: 320, height: 200 }]]),
      );
      // An unsupported header is recorded as unsized and not read again.
      expect(store.listUnsizedImageAttachments(10)).toEqual([]);
      expect(await recordStoredImageSizes(store, root)).toBe(0);
    } finally {
      await harness.dispose();
    }
  });

  // Review finding 7: a blob that cannot be read now may be readable later.
  it("leaves a blob it cannot read unsized and sizes it once the blob is back", async () => {
    const { harness, root, store, task } = setup();
    try {
      await settleLoadPass();
      // The blob is unreadable when the pass runs, as on a volume not yet mounted.
      const image = await legacyImage(store, root, task.id, "late.png");
      const blob = join(root, image.blobPath);
      await recordStoredImageSizes(store, root);
      expect(store.listUnsizedImageAttachments(10).map(({ id }) => id)).toEqual([image.id]);
      const markdown = `![late](${attachmentDownloadUrl(image.id)})`;
      expect(sizeMarkdownImages(store, [markdown])).toEqual([markdown]);

      await mkdir(dirname(blob), { recursive: true });
      await writeFile(blob, pngHeader(64, 48));
      expect(await recordStoredImageSizes(store, root)).toBe(1);
      expect(store.listUnsizedImageAttachments(10)).toEqual([]);
      // List and detail reads size descriptions and comments through this one call.
      expect(sizeMarkdownImages(store, [markdown, `See ${markdown}`])).toEqual([
        `![late](${attachmentDownloadUrl(image.id, { width: 64, height: 48 })})`,
        `See ![late](${attachmentDownloadUrl(image.id, { width: 64, height: 48 })})`,
      ]);
    } finally {
      await harness.dispose();
    }
  });

  it("sizes a readable image behind more unreadable rows than one batch holds", async () => {
    const { bb, harness, root, store, task } = setup();
    try {
      await settleLoadPass();
      const batchSize = 4;
      const unreadable = [];
      for (let index = 0; index < batchSize * 2 + 1; index += 1) {
        const missing = await legacyImage(store, root, task.id, `gone-${index}.png`);
        unreadable.push(missing.id);
      }
      const good = await legacyImage(store, root, task.id, "good.png", pngHeader(10, 20));
      backdate(bb, unreadable, "2000-01-01T00:00:00.000Z");
      backdate(bb, [good.id], "2000-01-02T00:00:00.000Z");
      expect(store.listUnsizedImageAttachments(batchSize * 3).at(-1)?.id).toBe(good.id);

      // One sweep reaches the good row; a second retries only the unreadable ones.
      expect(await recordStoredImageSizes(store, root, batchSize)).toBe(1);
      expect(store.attachmentImageSizes([good.id]).get(good.id)).toEqual({ width: 10, height: 20 });
      expect(await recordStoredImageSizes(store, root, batchSize)).toBe(0);
      expect(
        store
          .listUnsizedImageAttachments(batchSize * 3)
          .map(({ id }) => id)
          .sort(),
      ).toEqual([...unreadable].sort());
    } finally {
      await harness.dispose();
    }
  });

  it("records an uploaded image's size and returns it in the upload URL", async () => {
    const { harness, store, task } = setup();
    try {
      const header = Buffer.alloc(24);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
      header.write("IHDR", 12, "ascii");
      header.writeUInt32BE(48, 16);
      header.writeUInt32BE(30, 20);
      const response = await upload(harness, task.id, header, "shot.png");
      const { attachmentId, url } = (await response.json()) as {
        attachmentId: string;
        url: string;
      };
      expect(url).toBe(attachmentDownloadUrl(attachmentId, { width: 48, height: 30 }));
      expect(store.attachmentImageSizes([attachmentId]).get(attachmentId)).toEqual({
        width: 48,
        height: 30,
      });
    } finally {
      await harness.dispose();
    }
  });
});
