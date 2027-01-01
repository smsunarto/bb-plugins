import { sqlOps, type Database } from "./sql.ts";
import { createHash } from "node:crypto";
import { z } from "zod";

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
