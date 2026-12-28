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

/**
 * SQL for the rows Captain shows. A row an earlier build left on a task that
 * never went to Linear keeps its old key and an archive locator; it stays in
 * the database, and out of every read.
 */
export const visibleReference =
  "(excluded_archive_locator IS NULL AND (linear_issue_id IS NOT NULL OR task_key IS NULL))";

const key = z.string();
/**
 * The task keys from before Linear, as the one-time move sealed them: each old
 * key's issue, or the archive an unmoved task went to. Only installs that made
 * the move have one. Its digest was checked against the export it came from.
 */
const manifestSchema = z.object({
  tasks: z.array(
    z.discriminatedUnion("status", [
      z.object({
        status: z.literal("excluded"),
        legacyKey: key,
        aliases: z.array(key),
        archiveLocator: z.unknown(),
      }),
      z.object({
        status: z.literal("migrated"),
        legacyKey: key,
        aliases: z.array(key),
        organizationId: z.string(),
        teamId: z.string(),
        issueId: z.string(),
        identifier: key,
        url: z.string(),
      }),
    ]),
  ),
});
type OldTask = z.infer<typeof manifestSchema>["tasks"][number];
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
function indexManifest({ tasks }: z.infer<typeof manifestSchema>) {
  const keys = new Map<string, OldTask>();
  const issues = new Map<string, Extract<OldTask, { status: "migrated" }>>();
  for (const task of tasks) {
    for (const old of [task.legacyKey, ...task.aliases]) keys.set(old, task);
    if (task.status === "migrated") issues.set(task.issueId, task);
  }
  return { keys, issues };
}

export function referenceStore(db: Database) {
  // Invalidate the verified index if a maintenance edit touches the sealed body.
  db.exec(`
 CREATE TRIGGER IF NOT EXISTS invalidate_manifest AFTER UPDATE ON migration_manifest BEGIN DELETE FROM migration_checkpoints; END;
 CREATE TRIGGER IF NOT EXISTS remove_manifest AFTER DELETE ON migration_manifest BEGIN DELETE FROM migration_checkpoints; END;`);
  const { get } = sqlOps(db);
  let cache: { digest: string; index: ReturnType<typeof indexManifest> } | undefined;
  function stored() {
    const current = get<{ digest: string }>(
      "SELECT digest FROM migration_checkpoints JOIN migration_manifest USING(version) WHERE version=1",
    );
    if (!current) return null;
    if (cache?.digest === current.digest) return cache.index;
    const row = get<{ body: string }>("SELECT body FROM migration_manifest WHERE version=1");
    if (!row || hash(row.body) !== current.digest) return null;
    cache = {
      digest: current.digest,
      index: indexManifest(manifestSchema.parse(JSON.parse(row.body))),
    };
    return cache.index;
  }
  const damaged = () =>
    get("SELECT 1 FROM migration_manifest UNION ALL SELECT 1 FROM migration_checkpoints") !==
    undefined;
  return {
    /** An old key's task; null when it is not one, undefined when the record of them is damaged. */
    oldKey(k: string): OldTask | null | undefined {
      const index = stored();
      if (index) return index.keys.get(k) ?? null;
      return damaged() ? undefined : null;
    },
    /** The team and link of an issue that came with the move. */
    issueScope: (id: string) => stored()?.issues.get(id),
  };
}
