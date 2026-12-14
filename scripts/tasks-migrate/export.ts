import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { MAX_UPLOAD_BYTES } from "../../plugins/linear-agent/src/server/data-contract.ts";
import { exportMetaSchema, pageSchema, type Task, type ExportMeta } from "./schema.ts";

export function snapshot<T>(file: string, read: (db: Database) => T) {
  const db = new Database(file, { readonly: true });
  try {
    return db.transaction(() => read(db))();
  } finally {
    db.close();
  }
}
export function save(path: string, body: string) {
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, body, { flag: "wx", mode: 0o600 });
  renameSync(tmp, path);
}
export const hash = (body: string) => createHash("sha256").update(body).digest("hex");
type FileRow = Task["attachments"][number];
export function inspect(root: string, file: FileRow, out?: string) {
  const { blobPath, id } = file;
  const parts = blobPath.split("/");
  if (
    parts.length !== 3 ||
    parts[0] !== "blobs" ||
    (parts[1] !== id && parts[1] !== "pending") ||
    // oxlint-disable-next-line no-control-regex -- Legacy sanitizeFileName removes ASCII controls but keeps C1.
    /[\\\u0000-\u001f\u007f]/u.test(blobPath) ||
    !parts[2]?.trim() ||
    parts.some((p) => !p || p === "." || p === "..")
  )
    throw Error("Invalid blob path " + blobPath);
  const path = resolve(root, id, parts[2]!);
  file.missingBlob = parts[1] === "pending" || !existsSync(path);
  file.sha256 = null;
  if (!file.missingBlob) {
    if (realpathSync(path) !== path) throw Error("Unexpected blob link " + path);
    const dest = out && join(out, blobPath);
    if (dest) mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    hashBlob(path, file, dest);
  }
  file.oversize = file.sizeBytes > MAX_UPLOAD_BYTES;
  return file;
}
function hashBlob(path: string, file: FileRow, dest?: string) {
  const fd = openSync(path, "r");
  try {
    const digest = createHash("sha256"),
      buf = Buffer.alloc(65536);
    let size = 0;
    const tmp = dest && dest + "." + randomUUID();
    for (;;) {
      const n = readSync(fd, buf);
      const chunk = buf.subarray(0, n);
      if (tmp) writeFileSync(tmp, chunk, { flag: size ? "a" : "wx", mode: 0o600 });
      if (!n) break;
      digest.update(chunk);
      size += n;
    }
    if (dest && tmp) renameSync(tmp, dest);
    file.sha256 = digest.digest("hex");
    file.sizeBytes = size;
  } finally {
    closeSync(fd);
  }
}
function readTasks(db: Database) {
  const tasks = db
    .query<Task, []>(
      `SELECT t.id,p.prefix||'-'||t.number AS key,p.prefix projectKey,p.id projectId,p.name projectName,p.linked_bb_project_id linkedBbProjectId,t.title,t.description,t.status,t.priority,t.due_date dueDate,t.position,t.parent_task_id parentId,t.created_at createdAt,t.updated_at updatedAt,t.status_changed_at statusChangedAt FROM tasks t LEFT JOIN projects p ON p.id=t.project_id ORDER BY p.prefix,t.number`,
    )
    .all();
  const aliases = db.query<{ key: string }, [string]>(
    "SELECT prefix||'-'||number AS key FROM task_key_aliases WHERE task_id=? ORDER BY key",
  );
  const comments = db.query<Task["comments"][number], [string]>(
    "SELECT id,kind,author_name authorName,preset_name presetName,thread_id threadId,body,created_at createdAt FROM comments WHERE task_id=? ORDER BY created_at,rowid",
  );
  const files = db.query<FileRow, [string, string]>(
    "SELECT id,comment_id commentId,file_name fileName,mime,size_bytes sizeBytes,blob_path blobPath FROM attachments WHERE task_id=? OR comment_id IN (SELECT id FROM comments WHERE task_id=?) ORDER BY created_at,rowid",
  );
  const threads = db.query<Task["threads"][number], [string]>(
    "SELECT id,thread_id threadId,preset_name presetName,title,live_status liveStatus,attached_at attachedAt FROM task_threads WHERE task_id=? ORDER BY attached_at,rowid",
  );
  for (const t of tasks) {
    t.aliases = aliases.all(t.id).map((a) => a.key);
    t.comments = comments.all(t.id);
    t.attachments = files.all(t.id, t.id);
    t.threads = threads.all(t.id);
  }
  return tasks;
}
export function summarize(
  raw: string,
  pages: ReturnType<typeof pageSchema.parse>[],
  blobsDir: string,
) {
  const projects = new Map<string, ExportMeta["projects"][number]>();
  const blobManifest: ExportMeta["blobManifest"] = [];
  const lines = raw.split("\n");
  let totalTasks = 0;
  const summaries = pages.map(({ page, tasks }, i) => {
    if (page !== i + 1) throw Error("Invalid page sequence");
    for (const { projectId, projectName, projectKey, linkedBbProjectId, attachments } of tasks) {
      totalTasks++;
      const summary = projects.get(projectId) ?? {
        projectId,
        projectName,
        projectKey,
        linkedBbProjectId,
        count: 0,
      };
      summary.count++;
      projects.set(projectId, summary);
      for (const { id, blobPath, sha256, sizeBytes, missingBlob, oversize } of attachments)
        blobManifest.push({ id, blobPath, sha256, sizeBytes, missingBlob, oversize });
    }
    return { page, count: tasks.length, digest: hash(lines[i]!) };
  });
  return exportMetaSchema.parse({
    blobsDir,
    digest: hash(raw),
    pages: summaries,
    pageCount: pages.length,
    totalTasks,
    projects: [...projects.values()],
    blobManifest,
  });
}
export function exportTasks(db: string, blobs: string, out: string, size = 100, copy = false) {
  if (!Number.isInteger(size) || size < 1 || size > 500) throw Error("page-size must be 1–500");
  const root = existsSync(blobs) ? realpathSync(blobs) : resolve(blobs);
  const tasks = snapshot(db, readTasks);
  const pages = [];
  for (let start = 0; start < tasks.length; start += size) {
    const rows = tasks.slice(start, start + size);
    for (const t of rows)
      for (const file of t.attachments) inspect(root, file, copy ? out : undefined);
    pages.push(pageSchema.parse({ page: pages.length + 1, tasks: rows }));
  }
  const raw = pages.map((p) => JSON.stringify(p) + "\n").join("");
  const meta = summarize(raw, pages, copy ? "blobs" : root);
  save(join(out, "export.ndjson"), raw);
  save(join(out, "export-meta.json"), JSON.stringify(meta, null, 2));
  return meta;
}
