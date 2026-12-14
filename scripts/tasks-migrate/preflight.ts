import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { MAX_UPLOAD_BYTES } from "../../plugins/linear-agent/src/server/data-contract.ts";
import { resolve } from "node:path";
import { inspect, snapshot, summarize } from "./export.ts";
import {
  dependencySchema,
  exportMetaSchema,
  pageSchema,
  planSchema,
  teamSchema,
  type Dependency,
  type Plan,
  type Task,
} from "./schema.ts";

// Keep in lockstep with references.ts. Avoid loading report bodies and ask text.
const predicates = {
  task_owners: "0",
  issue_verdicts: "0",
  notes: "0",
  notices: "0",
  issue_threads:
    "live_status IS NULL OR live_status IN ('starting','working','idle','errored','blocked')",
  crew_reports: "delivery_state='pending'",
  pending_adoptions: "1",
  fallbacks: "woke_at IS NULL OR (held_seq IS NOT NULL AND hold_released=0)",
  asks: "answer IS NULL OR answer_delivered_at IS NULL OR id IN (SELECT id FROM held_answer_comments)",
};
type Ref = {
  rid: number;
  busy: number;
  task_id?: string;
  task_key?: string;
  comment_id?: string;
  key?: string;
  kind?: string;
};
function captainRows(path: string) {
  return snapshot(path, (db) =>
    Object.entries(predicates).flatMap(([table, busy]) => {
      const fields =
        table === "notices"
          ? "key"
          : table === "asks"
            ? "task_key,kind"
            : table === "notes"
              ? "task_key"
              : table === "crew_reports"
                ? "task_key,task_id,comment_id"
                : "task_key,task_id";
      return db
        .query<Ref, []>(`SELECT rowid rid,(${busy}) busy,${fields} FROM ${table} ORDER BY rowid`)
        .all()
        .map((row) => Object.assign(row, { table }));
    }),
  );
}
const closed = (t: Task) => t.status === "done" || t.status === "canceled";
type Options = {
  exportDir: string;
  captainDb?: string;
  deps?: unknown;
  include?: string[];
  parents?: boolean;
  policy?: "archive-note" | "fail";
};
export function preflight(raw: string, metadata: unknown, map: unknown, options: Options) {
  const meta = exportMetaSchema.parse(metadata);
  if (raw && !raw.endsWith("\n")) throw Error("Missing final LF");
  const pages = raw
    .split("\n")
    .slice(0, -1)
    .map((line) => pageSchema.parse(JSON.parse(line)));
  if (!isDeepStrictEqual(meta, summarize(raw, pages, meta.blobsDir)))
    throw Error("Export metadata mismatch");
  const { digest, pages: summaries, totalTasks, pageCount } = meta;
  const blobRoot = resolve(realpathSync(options.exportDir), meta.blobsDir);
  const teams = z.record(z.string(), z.unknown()).parse(map);
  const errors: string[] = [],
    dependencies: Dependency[] = [],
    archiveOnly: string[] = [];
  const attachments: { key: string; id: string; missingBlob: boolean; oversize: boolean }[] = [];
  const migrated: Plan["migrated"] = [],
    excluded: Plan["excluded"] = [];
  const ids = new Map<string, Task>(),
    keys = new Map<string, Task>(),
    comments = new Map<string, Task>();
  const selected = new Set<Task>();
  function add(index: Map<string, Task>, k: string, t: Task) {
    if (index.has(k)) errors.push("Duplicate reference " + k);
    index.set(k, t);
  }
  function selectTasks() {
    for (const t of pages.flatMap((p) => p.tasks)) {
      add(ids, t.id, t);
      for (const k of [t.key, ...t.aliases]) add(keys, k, t);
      for (const c of t.comments) add(comments, c.id, t);
      if (!closed(t)) selected.add(t);
    }
    for (const k of options.include ?? []) {
      const t = keys.get(k);
      if (!t || !closed(t)) errors.push("Expected closed task " + k);
      else selected.add(t);
    }
  }
  selectTasks();
  function depend(kind: Dependency["kind"], source: Task, target: Task, detail?: string) {
    dependencies.push({
      kind,
      sourceTaskId: source.id,
      sourceKey: source.key,
      targetTaskId: target.id,
      targetKey: target.key,
      unresolved: !selected.has(target),
      detail,
    });
  }
  function checkParents() {
    // Walk even excluded ancestors so one report lists the entire required chain.
    const ancestors = new Set(selected);
    for (const t of ids.values())
      if (t.parentId && !ids.has(t.parentId)) errors.push("Unknown parent of " + t.key);
    checkCycles();
    function checkCycles() {
      const visited = new Set<Task>();
      for (const start of ids.values()) {
        const path = new Set<Task>();
        let t: Task | undefined = start;
        while (t && !visited.has(t)) {
          if (path.has(t)) {
            errors.push("Parent cycle " + t.key);
            break;
          }
          path.add(t);
          t = t.parentId ? ids.get(t.parentId) : undefined;
        }
        for (const item of path) visited.add(item);
      }
    }
    for (const t of ancestors) {
      const parent = t.parentId && ids.get(t.parentId);
      if (parent && closed(parent)) {
        ancestors.add(parent);
        if (options.parents) selected.add(parent);
        depend("closed_parent", t, parent);
      }
    }
  }
  checkParents();
  function auditCaptain() {
    if (options.captainDb) {
      const rows = captainRows(options.captainDb);
      const reports = new Map(
        rows.filter((r) => r.comment_id).map((r) => [r.comment_id, r.task_id]),
      );
      for (const row of rows) auditRow(row);
      function auditRow(row: Ref & { table: string }) {
        const detail = row.table + " row " + row.rid;
        const cid =
          row.comment_id ?? row.key?.match(/^(?:health:report|push:undeliverable):(.+)$/u)?.[1];
        const id = row.task_id ?? (cid && reports.get(cid));
        if (id == null && row.task_key == null && cid == null) return;
        function resolveTask() {
          if (id != null) return ids.get(id);
          if (row.task_key != null) return keys.get(row.task_key);
          // Captain indexes comment mappings only for migrated tasks.
          const owner = cid && comments.get(cid);
          if (owner && selected.has(owner)) return owner;
        }
        const t = resolveTask();
        if (!t || (row.task_key != null && keys.get(row.task_key) !== t)) {
          errors.push("Orphan or ambiguous " + detail + " " + (cid ?? id ?? row.task_key));
          return;
        }
        if (cid && comments.get(cid) !== t && (selected.has(t) || comments.has(cid)))
          errors.push("Missing or conflicting comment " + cid + " " + detail);
        if (row.busy && closed(t)) depend(referenceKind(row), t, t, detail);
      }
      function referenceKind(r: Ref & { table: string }): Dependency["kind"] {
        if (r.table === "asks") return r.kind === "ship" ? "ship_work" : "ask";
        return r.table === "fallbacks" ? "fallback" : "pending_crew";
      }
    }
  }
  auditCaptain();
  function importDependencies() {
    if (options.deps !== undefined) {
      const list = z.array(dependencySchema);
      const input = Array.isArray(options.deps)
        ? list.parse(options.deps)
        : z.object({ dependencies: list }).parse(options.deps).dependencies;
      for (const d of input) {
        const task = ids.get(d.targetTaskId);
        if (
          !task ||
          task.key !== d.targetKey ||
          d.sourceKey !== d.targetKey ||
          d.sourceTaskId !== d.targetTaskId ||
          d.kind === "closed_parent"
        )
          errors.push("Invalid Captain dependency " + d.targetKey);
        else depend(d.kind, task, task, d.detail);
      }
    }
  }
  importDependencies();
  let calls = 0;
  function partition() {
    for (const { page, tasks } of pages)
      for (const [index, t] of tasks.entries()) {
        const legacy = {
          legacyKey: t.key,
          legacyProject: t.projectKey,
          legacyProjectId: t.projectId,
          legacyTaskId: t.id,
          aliases: t.aliases,
        };
        if (!selected.has(t)) {
          excluded.push({
            ...legacy,
            status: "excluded",
            archiveLocator: { exportDigest: digest, page, index },
          });
          continue;
        }
        const team = teamSchema.safeParse(teams[t.projectKey]);
        if (!team.success) errors.push("Missing or invalid team for " + t.projectKey);
        else migrated.push({ ...legacy, ...team.data });
        estimate(t);
      }
  }
  partition();
  function estimate(t: Task) {
    // Create + rewrite, one comment/thread each, upload ticket + attachment per file.
    calls += 2 + t.comments.length + t.threads.length;
    for (const file of t.attachments) {
      const current = inspect(blobRoot, { ...file });
      const missingBlob = file.missingBlob || !file.sha256 || current.sha256 !== file.sha256,
        oversize = file.sizeBytes > MAX_UPLOAD_BYTES;
      if (!missingBlob && !oversize) {
        calls += 2;
        continue;
      }
      attachments.push({ key: t.key, id: file.id, missingBlob, oversize });
      if (options.policy === "archive-note") archiveOnly.push(file.id);
      else errors.push("Unavailable attachment " + file.id);
    }
  }
  const blocked = errors.length > 0 || dependencies.some((d) => d.unresolved);
  const report = {
    digest,
    blocked,
    errors: [...new Set(errors)],
    dependencies,
    attachments,
    archiveOnly,
    migratedCount: selected.size,
    excludedCount: excluded.length,
    budget: { calls, requestsPerHour: 1500, windows: Math.ceil(calls / 1500) },
  };
  const plan = blocked
    ? null
    : planSchema.parse({
        version: 1,
        export: { digest, pages: summaries, totalTasks, pageCount },
        migrated,
        excluded,
        dependencies,
        archiveOnly,
      });
  return { report, plan };
}
