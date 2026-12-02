import {
  createUlid,
  nowIso,
  requireNonEmpty,
  validateBlobPath,
  type PluginDatabase,
} from "./shared";
import type {
  Attachment,
  Comment,
  CreateAttachmentInput,
  Task,
  UpdateAttachmentInput,
} from "./types";

interface AttachmentRowFields {
  id: string;
  file_name: string;
  mime: string;
  size_bytes: number;
  blob_path: string;
  is_image: number;
  created_at: string;
}

/** The owner shapes the attachments table's CHECK constraint admits. */
type AttachmentRow = AttachmentRowFields &
  ({ task_id: string; comment_id: null } | { task_id: null; comment_id: string });

function attachmentFromRow(row: AttachmentRow): Attachment {
  return {
    id: row.id,
    owner:
      row.task_id !== null
        ? { kind: "task", taskId: row.task_id }
        : { kind: "comment", commentId: row.comment_id },
    fileName: row.file_name,
    mime: row.mime,
    sizeBytes: row.size_bytes,
    blobPath: row.blob_path,
    isImage: row.is_image === 1,
    createdAt: row.created_at,
  };
}

export function createAttachmentStore(
  db: PluginDatabase,
  deps: {
    requireTask: (id: string) => Task;
    requireComment: (id: string) => Comment;
  },
) {
  const getAttachmentRow = db.prepare<[string], AttachmentRow>(
    "SELECT * FROM attachments WHERE id = ?",
  );

  function getAttachment(id: string): Attachment | undefined {
    const row = getAttachmentRow.get(id);
    return row ? attachmentFromRow(row) : undefined;
  }

  function requireAttachment(id: string): Attachment {
    const attachment = getAttachment(id);
    if (!attachment) throw new Error(`Attachment not found: ${id}`);
    return attachment;
  }

  function createAttachment(input: CreateAttachmentInput): Attachment {
    const { owner } = input;
    if (owner.kind === "task") deps.requireTask(owner.taskId);
    else deps.requireComment(owner.commentId);
    const taskId = owner.kind === "task" ? owner.taskId : null;
    const commentId = owner.kind === "comment" ? owner.commentId : null;
    const id = createUlid();
    db.prepare<
      [string, string | null, string | null, string, string, number, string, number, string]
    >(
      `
      INSERT INTO attachments (
        id, task_id, comment_id, file_name, mime, size_bytes, blob_path,
        is_image, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      id,
      taskId,
      commentId,
      requireNonEmpty(input.fileName, "Attachment fileName"),
      requireNonEmpty(input.mime, "Attachment mime"),
      input.sizeBytes,
      validateBlobPath(input.blobPath),
      input.isImage ? 1 : 0,
      nowIso(),
    );
    return requireAttachment(id);
  }

  function listAttachmentsForTask(taskId: string): Attachment[] {
    return db
      .prepare<[string], AttachmentRow>(
        `
        SELECT * FROM attachments WHERE task_id = ? ORDER BY created_at, id
      `,
      )
      .all(taskId)
      .map(attachmentFromRow);
  }

  function countAttachmentsForTasks(taskIds: readonly string[]): Map<string, number> {
    const counts = new Map<string, number>(taskIds.map((taskId) => [taskId, 0]));
    if (taskIds.length === 0) return counts;
    const rows = db
      .prepare<string[], { task_id: string; count: number }>(
        `
        SELECT task_id, COUNT(*) AS count FROM attachments
        WHERE task_id IN (${taskIds.map(() => "?").join(", ")})
        GROUP BY task_id
      `,
      )
      .all(...taskIds);
    for (const row of rows) counts.set(row.task_id, row.count);
    return counts;
  }

  function listAttachmentsForComment(commentId: string): Attachment[] {
    return db
      .prepare<[string], AttachmentRow>(
        `
        SELECT * FROM attachments WHERE comment_id = ? ORDER BY created_at, id
      `,
      )
      .all(commentId)
      .map(attachmentFromRow);
  }

  /** A task's comment attachments, keyed by the owning comment. */
  function listCommentAttachmentsForTask(taskId: string): Map<string, Attachment[]> {
    const rows = db
      .prepare<[string], AttachmentRow & { comment_id: string }>(
        `
        SELECT * FROM attachments
        WHERE comment_id IN (SELECT id FROM comments WHERE task_id = ?)
        ORDER BY created_at, id
      `,
      )
      .all(taskId);
    const byComment = new Map<string, Attachment[]>();
    for (const row of rows) {
      const list = byComment.get(row.comment_id) ?? [];
      list.push(attachmentFromRow(row));
      byComment.set(row.comment_id, list);
    }
    return byComment;
  }

  function updateAttachment(id: string, input: UpdateAttachmentInput): Attachment {
    requireAttachment(id);
    db.prepare<[string, string]>("UPDATE attachments SET blob_path = ? WHERE id = ?").run(
      validateBlobPath(input.blobPath),
      id,
    );
    return requireAttachment(id);
  }

  /** Record an image's pixel size, or that its header holds none (`null`). */
  function setAttachmentImageSize(
    id: string,
    size: { width: number; height: number } | null,
  ): void {
    db.prepare<[number, number, string]>(
      "UPDATE attachments SET image_width = ?, image_height = ? WHERE id = ?",
    ).run(size?.width ?? 0, size?.height ?? 0, id);
  }

  /** The recorded pixel sizes of these attachments, in one read; ids without one are absent. */
  function attachmentImageSizes(
    ids: readonly string[],
  ): Map<string, { width: number; height: number }> {
    const sizes = new Map<string, { width: number; height: number }>();
    const unique = [...new Set(ids)];
    for (let start = 0; start < unique.length; start += 500) {
      const batch = unique.slice(start, start + 500);
      const rows = db
        .prepare<string[], { id: string; image_width: number; image_height: number }>(
          `
          SELECT id, image_width, image_height FROM attachments
          WHERE id IN (${batch.map(() => "?").join(", ")})
            AND image_width > 0 AND image_height > 0
        `,
        )
        .all(...batch);
      for (const row of rows)
        sizes.set(row.id, { width: row.image_width, height: row.image_height });
    }
    return sizes;
  }

  /**
   * Image attachments whose size has not been read yet, oldest first. `after` continues past the
   * last attachment a caller already tried, so rows it could not read do not come back first.
   */
  function listUnsizedImageAttachments(
    limit: number,
    after?: Pick<Attachment, "createdAt" | "id">,
  ): Attachment[] {
    return db
      .prepare<[string, string, number], AttachmentRow>(
        `
        SELECT * FROM attachments
        WHERE is_image = 1 AND image_width IS NULL AND (created_at, id) > (?, ?)
        ORDER BY created_at, id LIMIT ?
      `,
      )
      .all(after?.createdAt ?? "", after?.id ?? "", limit)
      .map(attachmentFromRow);
  }

  function deleteAttachment(id: string): boolean {
    return db.prepare<[string]>("DELETE FROM attachments WHERE id = ?").run(id).changes > 0;
  }

  return {
    createAttachment,
    getAttachment,
    listAttachmentsForTask,
    countAttachmentsForTasks,
    listAttachmentsForComment,
    listCommentAttachmentsForTask,
    updateAttachment,
    setAttachmentImageSize,
    attachmentImageSizes,
    listUnsizedImageAttachments,
    deleteAttachment,
  };
}
