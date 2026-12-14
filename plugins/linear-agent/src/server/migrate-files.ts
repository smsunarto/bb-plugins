import { createHash, randomUUID } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  renameSync,
  realpathSync,
  lstatSync,
  existsSync,
  createReadStream,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  checkpointSchema,
  planSchema,
  pageSchema,
  exportMetaSchema,
  type Task,
  type Plan,
  type Checkpoint,
} from "./migrate-schema.ts";
import { MAX_UPLOAD_BYTES } from "./data-contract.ts";

export type Base = { checkpoint: string; plan: string; json?: boolean };
export type Apply = Base & {
  export: string;
  meta?: string;
  manifest: string;
  "confirm-plan": string;
  "confirm-teams": string;
  "max-wait-ms"?: number;
};
export type FileRow = Task["attachments"][number];
export function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}
const hash = (body: string | Buffer) => createHash("sha256").update(body).digest("hex");
export function save(path: string, value: unknown) {
  const tmp = path + "." + randomUUID();
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}
function read(path: string) {
  const bytes = readFileSync(path);
  const raw = bytes.toString();
  check(Buffer.from(raw).equals(bytes), "Invalid UTF-8");
  return raw;
}
export function load(o: Base | Apply) {
  const raw = read(o.plan),
    plan = planSchema.parse(JSON.parse(raw)),
    planDigest = hash(raw),
    exportDigest = plan.export.digest;
  const fresh = "export" in o && !existsSync(o.checkpoint);
  const source = "export" in o ? checkOutputs(o, fresh) : null;
  const cp = checkpointSchema.parse(
    fresh
      ? {
          version: 1,
          exportDigest,
          planDigest,
          issues: {},
          comments: {},
          files: {},
          threads: {},
          archiveNotes: {},
        }
      : JSON.parse(read(o.checkpoint)),
  );
  check(cp.planDigest === planDigest && cp.exportDigest === exportDigest, "Checkpoint mismatch");
  const targets = new Map(plan.migrated.map((t) => [t.legacyTaskId, t]));
  check(
    targets.size === plan.migrated.length &&
      (fresh ||
        (targets.size === Object.keys(cp.issues).length &&
          Object.keys(cp.issues).every((id) => targets.has(id)))),
    "Invalid issue set",
  );
  return { plan, cp, targets, fresh, source };
}
export async function blob(root: string, f: FileRow, signal: AbortSignal, retain = true) {
  signal.throwIfAborted();
  const [prefix, id, name, ...extra] = f.blobPath.split("/");
  check(
    prefix === "blobs" &&
      id === f.id &&
      name &&
      !extra.length &&
      ![id, name].some((p) => p === "." || p === ".."),
    "Invalid blob path",
  );
  const path = root + sep + id + sep + name;
  const stat = lstatSync(path);
  check(stat.isFile() && realpathSync.native(path) === path, "Unsafe blob path " + id);
  check(stat.size === f.sizeBytes, "Blob size mismatch " + id);
  check(stat.size <= MAX_UPLOAD_BYTES, "Oversize blob " + id);
  const digest = createHash("sha256"),
    chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of createReadStream(path, { signal, highWaterMark: 256 * 1024 })) {
    signal.throwIfAborted();
    size += chunk.length;
    check(size <= f.sizeBytes, "Blob size mismatch " + id);
    digest.update(chunk);
    if (retain) chunks.push(chunk);
  }
  signal.throwIfAborted();
  check(size === f.sizeBytes && digest.digest("hex") === f.sha256, "Blob digest mismatch " + id);
  return Buffer.concat(chunks);
}
function ordered(tasks: Task[], targets: ReturnType<typeof load>["targets"]) {
  const children = new Map<string, Task[]>(),
    ready: Task[] = [],
    result: Task[] = [];
  for (const t of tasks) {
    if (!t.parentId) {
      ready.push(t);
      continue;
    }
    const p = targets.get(t.parentId),
      m = targets.get(t.id)!;
    check(
      p && p.teamId === m.teamId && p.organizationId === m.organizationId,
      "Invalid parent " + t.key,
    );
    const rows = children.get(t.parentId) ?? [];
    rows.push(t);
    children.set(t.parentId, rows);
  }
  function sortReady() {
    ready.sort((a, b) => b.position - a.position || b.key.localeCompare(a.key, "en"));
  }
  sortReady();
  while (ready.length) {
    const next = ready.pop()!;
    result.push(next);
    const added = children.get(next.id);
    if (added) {
      ready.push(...added);
      sortReady();
    }
  }
  check(result.length === tasks.length, "Parent cycle");
  return result;
}
export function canonicalOutput(path: string) {
  const name = basename(path);
  check(name && name !== "." && name !== ".." && !path.endsWith(sep), "Invalid output basename");
  // Native resolution follows a symlink before interpreting a subsequent "..".
  return join(realpathSync.native(dirname(path)), name);
}
function checkOutputs(o: Apply, fresh: boolean) {
  const dir = realpathSync.native(dirname(o.export)),
    metaPath = o.meta ?? join(dir, "export-meta.json");
  const meta = exportMetaSchema.parse(JSON.parse(read(metaPath))),
    root = meta.blobsDir === "blobs" ? join(dir, "blobs") : meta.blobsDir;

  const paths = [...[o.plan, o.export, metaPath].map(canonicalOutput), o.checkpoint, o.manifest];
  check(new Set(paths).size === paths.length, "Overlapping paths");
  const blobs = existsSync(root) ? realpathSync.native(root) : root;
  for (const path of [o.checkpoint, o.manifest]) {
    const rel = relative(blobs, path);
    check(
      (rel === ".." || rel.startsWith(".." + sep)) && path !== root,
      "Output overlaps blobs directory",
    );
    const stat = lstatSync(path, { throwIfNoEntry: false });
    check(!stat || stat.isFile(), "Expected regular output file");
  }
  check(!fresh || !existsSync(o.manifest), "Existing manifest requires original checkpoint");
  return { meta, root };
}
async function verifyBlobs(tasks: Task[], archive: Set<string>, root: string, signal: AbortSignal) {
  for (const t of tasks)
    for (const f of t.attachments) {
      if (archive.has(f.id)) continue;
      check(!f.commentId || t.comments.some((c) => c.id === f.commentId), "Unknown file comment");
      // Bound memory and stop before reading the next blob on cancellation.
      // react-doctor-disable-next-line react-doctor/async-await-in-loop
      await blob(root, f, signal, false);
    }
}
export async function prepare(o: Apply, state: ReturnType<typeof load>, signal: AbortSignal) {
  const { cp, plan, targets, fresh } = state;
  check(
    cp.planDigest.slice(0, 12) === o["confirm-plan"] &&
      [...new Set(plan.migrated.map((t) => t.teamKey))].sort().join(",") === o["confirm-teams"],
    "Confirmation mismatch",
  );
  check(state.source, "Missing export metadata");
  const { meta, root } = state.source;
  const raw = read(o.export);
  check(!raw || raw.endsWith("\n"), "Missing export trailing newline");
  check(hash(raw) === meta.digest && meta.digest === cp.exportDigest, "Export digest mismatch");
  const rows: Task[] = [],
    seen = new Set<string>(),
    excluded = new Map(plan.excluded.map((t) => [t.legacyTaskId, t]));
  const pages = (raw === "" ? [] : raw.slice(0, -1).split("\n")).map((line, i) => {
    const { page, tasks } = pageSchema.parse(JSON.parse(line));
    check(page === i + 1, "Page sequence");
    for (const [index, t] of tasks.entries()) {
      const m = targets.get(t.id),
        e = excluded.get(t.id),
        r = m ?? e;
      check(
        !seen.has(t.id) &&
          r &&
          r.legacyKey === t.key &&
          r.legacyProject === t.projectKey &&
          (!r.legacyProjectId || r.legacyProjectId === t.projectId) &&
          isDeepStrictEqual(r.aliases, t.aliases),
        "Plan task mismatch",
      );
      seen.add(t.id);
      if (m) rows.push(t);
      else
        check(
          e?.archiveLocator.page === page &&
            e.archiveLocator.index === index &&
            e.archiveLocator.exportDigest === cp.exportDigest,
          "Excluded task mismatch",
        );
    }
    return { page, count: tasks.length, digest: hash(line) };
  });
  for (const seal of [meta, plan.export])
    check(
      isDeepStrictEqual(seal.pages, pages) &&
        seal.pageCount === pages.length &&
        seal.totalTasks === seen.size &&
        seen.size === targets.size + plan.excluded.length &&
        rows.length === targets.size,
      "Export seal mismatch",
    );
  const archive = new Set(plan.archiveOnly);
  const tasks = ordered(rows, targets);
  assign(cp, tasks, archive, fresh);
  await verifyBlobs(tasks, archive, root, signal);
  return { tasks, archive, root };
}
const groups = ["issues", "comments", "files", "threads", "archiveNotes"] as const;
function assign(cp: Checkpoint, tasks: Task[], archive: Set<string>, fresh: boolean) {
  const keys = {
    issues: tasks,
    comments: tasks.flatMap((t) => t.comments),
    threads: tasks.flatMap((t) => t.threads),
    files: tasks.flatMap((t) => t.attachments),
    archiveNotes: tasks.filter((t) => t.attachments.some((f) => archive.has(f.id))),
  };
  for (const group of groups) {
    const records = cp[group];
    for (const { id } of keys[group]) {
      check(!(id in Object.prototype), "Invalid legacy id");
      if (fresh)
        records[id] =
          group === "files" || group === "threads"
            ? { state: "planned" }
            : { state: "planned", id: randomUUID() };
      check(Object.hasOwn(records, id), "Missing checkpoint row");
    }
    check(Object.keys(records).length === keys[group].length, "Checkpoint row mismatch");
  }
  check(
    !Object.values(cp.issues).some((i) => i.state === "quarantining" || i.state === "quarantined"),
    "Quarantined checkpoint",
  );
  for (const [id, f] of Object.entries(cp.files))
    check(f.state !== "archived" || archive.has(id), "Invalid file checkpoint");
}
export function summary(cp: Checkpoint, plan: Plan) {
  let complete = Object.keys(cp.issues).length === plan.migrated.length;
  const unknown: Record<string, string[]> = {};
  const counts = Object.fromEntries(
    groups.map((group) => {
      const totals: Record<string, number> = {};
      const pending: string[] = [];
      for (const [id, row] of Object.entries(cp[group])) {
        totals[row.state] = (totals[row.state] ?? 0) + 1;
        if (row.state === "unknown_outcome") pending.push(id);
        if (!["confirmed", "archived", "unresolvable"].includes(row.state)) complete = false;
      }
      unknown[group] = pending;
      return [group, totals];
    }),
  );
  return {
    exportDigest: cp.exportDigest,
    planDigest: cp.planDigest,
    ...counts,
    complete,
    unknown_outcome: unknown,
  };
}
