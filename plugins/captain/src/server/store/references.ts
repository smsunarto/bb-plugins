import { activeIssueThreadSql } from "./issue-thread-status.ts";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Database } from "./migrations.ts";

export function sqlOps(db: Database) {
  const stmts = new Map<string, ReturnType<Database["prepare"]>>();
  const stmt = (sql: string) => {
    let s = stmts.get(sql);
    if (!s) stmts.set(sql, (s = db.prepare<unknown[], unknown>(sql)));
    return s as unknown as {
      run: (...p: unknown[]) => { changes: number; lastInsertRowid: number | bigint };
      get: (...p: unknown[]) => unknown;
      all: (...p: unknown[]) => unknown[];
    };
  };
  return {
    run: (sql: string, params: unknown[] = []) => stmt(sql).run(...params),
    get: <R = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
      stmt(sql).get(...params) as R | undefined,
    all: <R = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
      stmt(sql).all(...params) as R[],
  };
}

export function parseColumn<T>(raw: string | null, schema: z.ZodType<T>): T | null {
  if (raw === null) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function referenceColumns(native: boolean) {
  return native
    ? {
        idColumn: "linear_issue_id",
        keyColumn: "linear_issue_key",
        commentColumn: "linear_comment_id",
      }
    : { idColumn: "task_id", keyColumn: "task_key", commentColumn: "comment_id" };
}
export const visibleReference = (native: boolean) =>
  native
    ? "(excluded_archive_locator IS NULL AND (linear_issue_id IS NOT NULL OR task_key IS NULL))"
    : "(task_key IS NOT NULL OR linear_issue_id IS NULL)";

const text = z.string().regex(/\S/u);
const uuid = z.uuid().lowercase();
const key = z.string().regex(/^[A-Z][A-Z0-9]*-[1-9]\d*$/u);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const count = z.int().nonnegative();
const legacy = {
  legacyProject: text,
  legacyProjectId: text.optional(),
  legacyTaskId: text,
  legacyKey: key,
  aliases: z.array(key),
};
export const schema = z.strictObject({
  version: z.literal(1),
  export: z.strictObject({
    digest,
    pages: z.array(z.strictObject({ page: count, count, digest })),
    pageCount: count.optional(),
    totalTasks: count.optional(),
    migratedCount: count.optional(),
    excludedCount: count.optional(),
  }),
  tasks: z.array(
    z.discriminatedUnion("status", [
      z.strictObject({
        ...legacy,
        status: z.literal("excluded"),
        archiveLocator: z.strictObject({ exportDigest: digest, page: count, index: count }),
      }),
      z.strictObject({
        ...legacy,
        status: z.literal("migrated"),
        organizationId: uuid,
        teamId: uuid,
        issueId: uuid,
        identifier: key.regex(/^[A-Z][A-Z0-9]{0,6}-/u),
        url: z.url({ protocol: /^https$/u }),
        comments: z.array(
          z.strictObject({
            legacyCommentId: text,
            commentId: uuid,
            origin: z.enum(["proven", "unproven"]),
          }),
        ),
        files: z.array(z.strictObject({ legacyFileId: text, attachmentId: uuid })),
      }),
    ]),
  ),
  dependencies: z.array(
    z.strictObject({
      kind: z.enum(["closed_parent", "ask", "pending_crew", "ship_work", "fallback"]),
      sourceTaskId: text,
      sourceKey: key,
      targetTaskId: text,
      targetKey: key,
      unresolved: z.boolean(),
      detail: text.optional(),
    }),
  ),
});
const pageSchema = z.object({
  page: count,
  tasks: z.array(
    z.looseObject({
      id: text,
      key,
      projectKey: text,
      aliases: z.array(key),
      status: z.enum(["backlog", "todo", "in_progress", "in_review", "done", "canceled"]),
      parentId: text.nullable(),
    }),
  ),
});
export type Manifest = z.infer<typeof schema>;
type Task = Manifest["tasks"][number];
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
function indexManifest(m: Manifest) {
  const ids = new Map<string, Task>(),
    keys = new Map<string, Task>(),
    issues = new Map<string, Extract<Task, { status: "migrated" }>>();
  const comments = new Map<string, { task: Task; id: string }>();
  const used = new Set<string>();
  function unique(value: string) {
    check(!used.has(value), "duplicate destination or mapping " + value);
    used.add(value);
  }
  for (const t of m.tasks) {
    unique("task:" + t.legacyTaskId);
    ids.set(t.legacyTaskId, t);
    for (const k of [t.legacyKey, ...t.aliases]) {
      unique("key:" + k);
      keys.set(k, t);
    }
    if (t.status === "excluded") continue;
    unique(t.issueId);
    unique("url:" + t.url);
    unique(t.organizationId + "/" + t.identifier);
    issues.set(t.issueId, t);
    for (const c of t.comments) {
      unique("comment:" + c.legacyCommentId);
      unique(c.commentId);
      comments.set(c.legacyCommentId, { task: t, id: c.commentId });
    }
    for (const f of t.files) {
      unique("file:" + f.legacyFileId);
      unique(f.attachmentId);
    }
  }
  for (const d of m.dependencies) {
    check(
      d.kind === "closed_parent" ||
        (d.sourceTaskId === d.targetTaskId && d.sourceKey === d.targetKey),
      "invalid single-task dependency " + d.kind,
    );

    check(
      ids.get(d.sourceTaskId)?.legacyKey === d.sourceKey &&
        ids.get(d.targetTaskId)?.legacyKey === d.targetKey,
      "orphan dependency",
    );
    check(
      !d.unresolved && ids.get(d.targetTaskId)?.status === "migrated",
      "unresolved " + d.kind + " " + d.targetKey,
    );
  }
  return { ids, keys, issues, comments };
}
function verify(m: Manifest, raw: string) {
  check(hash(raw) === m.export.digest, "bad export digest");
  check(!raw || raw.endsWith("\n"), "missing final LF");
  const lines = raw.split("\n").slice(0, -1);
  check(lines.length === m.export.pages.length, "page count mismatch");
  const index = indexManifest(m);
  const remaining = new Map(index.ids);
  const parents = new Map<string, string>();
  lines.forEach((line, i) => {
    const summary = m.export.pages[i];
    check(summary?.page === i + 1 && summary.digest === hash(line), "bad page number or digest");
    const page = pageSchema.parse(JSON.parse(line));
    check(page.page === i + 1 && page.tasks.length === summary.count, "bad page number or count");
    page.tasks.forEach((row, j) => {
      const task = remaining.get(row.id);
      check(
        task &&
          task.legacyProject === row.projectKey &&
          task.legacyKey === row.key &&
          JSON.stringify([...task.aliases].sort()) === JSON.stringify([...row.aliases].sort()),
        "missing or mismatched export mapping " + row.key,
      );
      remaining.delete(row.id);
      if (task.status === "excluded") {
        const a = task.archiveLocator;
        check(
          a.exportDigest === m.export.digest && a.page === i + 1 && a.index === j,
          "bad archiveLocator " + row.key,
        );
        check(
          row.status === "done" || row.status === "canceled",
          "excluded active task " + row.key,
        );
      }
      if (row.parentId !== null) {
        check(row.parentId !== row.id, "self parent " + row.id);
        parents.set(row.id, row.parentId);
      }
    });
  });
  check(!remaining.size, "missing export row");
  for (const [child, parent] of parents) {
    const target = index.ids.get(parent);
    check(target, "orphan parent " + parent);
    check(
      index.ids.get(child)?.status !== "migrated" || target.status === "migrated",
      "unresolved closed parent " + target.legacyKey,
    );
  }
  const counts = {
    pageCount: lines.length,
    totalTasks: index.ids.size,
    migratedCount: index.issues.size,
    excludedCount: index.ids.size - index.issues.size,
  };
  for (const k of Object.keys(counts) as (keyof typeof counts)[])
    check(m.export[k] === undefined || m.export[k] === counts[k], "bad " + k);
  return { ...index, counts };
}

const active: Record<string, string> = {
  task_owners: "0",
  issue_threads: activeIssueThreadSql,
  issue_verdicts: "0",
  crew_reports: "delivery_state='pending'",
  pending_adoptions: "1",
  fallbacks: "woke_at IS NULL OR (held_seq IS NOT NULL AND hold_released=0)",
  asks: "answer IS NULL OR answer_delivered_at IS NULL OR id IN (SELECT id FROM held_answer_comments)",
  notes: "0",
  notices: "0",
};
type Row = {
  rid: number;
  dimension?: string;
  task_id?: string | null;
  task_key?: string | null;
  comment_id?: string | null;
  key?: string;
  busy: number;
  linear_issue_id: string | null;
  linear_issue_key: string | null;
  linear_comment_id?: string | null;
  excluded_archive_locator: string | null;
};
type Index = ReturnType<typeof indexManifest>;
function resolveRow(db: Database, table: string, row: Row, { ids, keys, comments }: Index) {
  const oldComment =
    row.comment_id ??
    row.key?.match(/^(?:health:report|health:evidence|push:undeliverable):(.+)$/u)?.[1];
  if (row.task_id == null && row.task_key == null && oldComment == null) return null;
  const comment = oldComment ? comments.get(oldComment) : undefined;
  let task =
    row.task_id != null
      ? ids.get(row.task_id)
      : row.task_key != null
        ? keys.get(row.task_key)
        : comment?.task;
  if (table === "notices" && oldComment) {
    const report = db
      .prepare<[string], { task_id: string }>("SELECT task_id FROM crew_reports WHERE comment_id=?")
      .get(oldComment);
    if (report) task = ids.get(report.task_id);
  }
  check(
    task && (row.task_key == null || keys.get(row.task_key) === task),
    "orphan or ambiguous " + table + " row " + row.rid,
  );

  check(!comment || comment.task === task, "conflicting comment ownership " + oldComment);
  return { task, oldComment, comment };
}
function destination(db: Database, table: string, row: Row, index: Index) {
  const match = resolveRow(db, table, row, index);
  if (!match) return null;
  const { task, oldComment, comment } = match;
  const dest = task.status === "migrated" ? task : null;
  check(dest || !row.busy, "active " + table + " references excluded " + task.legacyKey);
  check(!dest || !oldComment || comment, "orphan comment " + oldComment);
  return {
    issue: dest?.issueId ?? null,
    identifier: dest?.identifier ?? null,
    locator: task.status === "excluded" ? JSON.stringify(task.archiveLocator) : null,
    cid: dest ? (comment?.id ?? null) : null,
  };
}
function needsUpdate(
  row: Row,
  { issue, identifier, locator, cid }: NonNullable<ReturnType<typeof destination>>,
  table: string,
) {
  if (
    row.linear_issue_id === issue &&
    row.linear_issue_key === identifier &&
    row.excluded_archive_locator === locator &&
    (row.linear_comment_id ?? null) === cid
  )
    return false;
  check(
    !row.linear_issue_id &&
      !row.linear_issue_key &&
      !row.excluded_archive_locator &&
      !row.linear_comment_id,
    "conflicting " + table + " reference",
  );
  return true;
}

// The final unique tuples include existing native-only rows and each planned
// destination exactly once. A replay of a row never competes with itself.
const dimensions: Record<string, string> = {
  task_owners: "captain_id",
  issue_threads: "thread_id",
  issue_verdicts: "field",
};
function referenceRows(db: Database, table: string, busy: string) {
  const cols = [
    "rowid AS rid",
    "linear_issue_id",
    "linear_issue_key",
    "excluded_archive_locator",
    `(${busy}) AS busy`,
    table === "notices" ? "key" : "task_key",
    ...(!["asks", "notes", "notices"].includes(table) ? ["task_id"] : []),
    ...(table === "crew_reports" ? ["comment_id"] : []),
    ...(table === "crew_reports" || table === "notices" ? ["linear_comment_id"] : []),
    ...(dimensions[table] ? [`${dimensions[table]} AS dimension`] : []),
  ];
  return db.prepare<[], Row>(`SELECT ${cols.join(",")} FROM ${table}`).all();
}
function reserveDestination(
  seen: Set<string>,
  table: string,
  row: Row,
  dest: ReturnType<typeof destination>,
) {
  const issue = dest?.issue ?? row.linear_issue_id;
  const unique =
    table === "crew_reports"
      ? (dest?.cid ?? row.linear_comment_id)
      : row.dimension !== undefined && issue
        ? JSON.stringify([row.dimension, issue])
        : null;
  if (unique == null) return;
  check(!seen.has(unique), `duplicate native destination in ${table} at row ${row.rid}`);
  seen.add(unique);
}
function migrateRows(db: Database, index: Index, apply: boolean) {
  const tables: Record<string, number> = {};
  const writes: Array<() => void> = [];
  for (const [table, busy] of Object.entries(active)) {
    const rows = referenceRows(db, table, busy);
    tables[table] = rows.length;
    const seen = new Set<string>();
    const withComment = table === "notices" || table === "crew_reports";
    const update = db.prepare(
      `UPDATE ${table} SET linear_issue_id=?,linear_issue_key=?,excluded_archive_locator=?${withComment ? ",linear_comment_id=?" : ""} WHERE rowid=?`,
    );
    for (const row of rows) {
      const dest = destination(db, table, row, index);
      reserveDestination(seen, table, row, dest);
      if (!dest || !needsUpdate(row, dest, table)) continue;
      const { issue, identifier, locator, cid } = dest;
      writes.push(() =>
        update.run(issue, identifier, locator, ...(withComment ? [cid] : []), row.rid),
      );
    }
  }
  if (apply) for (const write of writes) write();
  return { tables, changed: writes.length };
}
const INERT_COLS = [
  ["captains", "merge_task_key"],
  ["captains", "dream_task_key"],
  ["issue_verdicts_carried", "task_id"],
  ["issue_verdicts", "mirrored_at"],
  ["issue_verdicts", "mirror_abandoned_at"],
] as const;
export function referenceStore(db: Database, native: boolean) {
  // Invalidate the verified index if a maintenance edit touches the sealed body.
  db.exec(`
 CREATE TRIGGER IF NOT EXISTS invalidate_manifest AFTER UPDATE ON migration_manifest BEGIN DELETE FROM migration_checkpoints; END;
 CREATE TRIGGER IF NOT EXISTS remove_manifest AFTER DELETE ON migration_manifest BEGIN DELETE FROM migration_checkpoints; END;`);
  const { run, get } = sqlOps(db);
  const readManifest = () =>
    get<{ body: string; digest: string }>(
      "SELECT body,digest FROM migration_manifest JOIN migration_checkpoints USING(version) WHERE version=1",
    );
  let cache: { digest: string; index: Index } | undefined;
  function stored() {
    const current = get<{ digest: string }>(
      "SELECT digest FROM migration_checkpoints JOIN migration_manifest USING(version) WHERE version=1",
    );
    if (!current) return null;
    if (cache?.digest === current.digest) return cache.index;
    const row = readManifest();
    if (!row || hash(row.body) !== row.digest) return null;
    cache = { digest: row.digest, index: indexManifest(schema.parse(JSON.parse(row.body))) };
    return cache.index;
  }
  return {
    native,
    verifiedIndex: stored,
    verifyApplied() {
      const index = stored();
      if (!index || migrateRows(db, index, false).changed)
        throw new Error("incomplete Captain mappings");
      const audit = JSON.parse(
        get<{ audit: string }>("SELECT audit FROM migration_checkpoints WHERE version=1")!.audit,
      );
      if (
        audit.totalTasks !== index.ids.size ||
        audit.migratedCount !== index.issues.size ||
        audit.excludedCount !== index.ids.size - index.issues.size
      )
        throw new Error("manifest count mismatch");
      return index;
    },
    taskRef: (t: { key: string; id: string }) => (native ? t.id : t.key),
    oldKey: (k: string) => {
      const index = stored();
      return index ? (index.keys.get(k) ?? null) : undefined;
    },
    issueScope: (id: string) => stored()?.issues.get(id),
    migrateReferences(input: string, raw: string, apply: boolean) {
      const manifest = schema.parse(JSON.parse(input));
      const index = verify(manifest, raw);
      const body = JSON.stringify(manifest);
      const digest = hash(body);
      return db.transaction(() => {
        const previous = readManifest();
        check(
          previous ||
            !get(
              "SELECT version FROM migration_manifest UNION SELECT version FROM migration_checkpoints",
            ),
          "incomplete migration checkpoint",
        );
        check(
          !previous || (previous.body === body && previous.digest === digest),
          "different or incomplete migration checkpoint",
        );
        const { tables, changed } = migrateRows(db, index, apply);
        const inert = Object.fromEntries(
          INERT_COLS.map(([t, c]) => [
            c === "task_id" ? t : c,
            get<{ n: number }>(`SELECT count(${c}) AS n FROM ${t}`)!.n,
          ]),
        );
        const audit = { ...index.counts, tables, inert, changed };
        if (apply && !previous) {
          run("INSERT INTO migration_manifest VALUES(1,?)", [body]);
          run("INSERT INTO migration_checkpoints VALUES(1,?,?)", [digest, JSON.stringify(audit)]);
        }
        return audit;
      })();
    },
  };
}
