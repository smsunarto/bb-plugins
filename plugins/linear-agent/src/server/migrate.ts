import { z } from "zod";
import {
  manifestSchema,
  checkpointSchema,
  type Checkpoint,
  type Task,
  type Plan,
} from "./migrate-schema.ts";
import type { CliDeps } from "./cli.ts";
import {
  blob,
  canonicalOutput,
  check,
  load,
  prepare,
  save,
  summary,
  type Base,
  type Apply,
} from "./migrate-files.ts";
import { missingGrant, Pause, plane, type Plane } from "./migrate-data.ts";
type Deps = Pick<CliDeps, "data" | "appUrl" | "getThread">;
type Target = { organizationId: string; teamId: string; issueId: string };
type Quarantine = Base & { "confirm-quarantine": string; "max-wait-ms"?: number };
const token = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
function contentType(mime: string) {
  const type = mime.split(";")[0]!.trim(),
    parts = type.split("/");
  return parts.length === 2 && parts.every((p) => token.test(p))
    ? type
    : "application/octet-stream";
}
// One writer owns the checkpoint. Each step must settle before admitting another.
async function serial<T>(p: Plane, rows: readonly T[], step: (row: T) => Promise<void>) {
  for (const row of rows) {
    p.signal.throwIfAborted();
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    await step(row);
  }
}
async function comment(
  p: Plane,
  target: Target,
  row: Checkpoint["comments"][string],
  body: string,
) {
  if (row.state === "confirmed") return;
  const { id } = row;
  if (row.state === "planned" || !(await p.hasComment(target, id))) {
    const result = await p.call(
      () => p.api.dataCommentCreate({ ...target, id, body }, p.ctx(target.organizationId)),
      {
        ...target,
        intent: row,
      },
    );
    check(result.id === id && result.issueId === target.issueId, "Comment mismatch");
  }
  row.state = "confirmed";
  p.flush();
}
async function upload(
  p: Plane,
  target: Target,
  cp: Checkpoint,
  root: string,
  f: Task["attachments"][number],
) {
  const row = cp.files[f.id]!;
  if (row.state === "confirmed") return;
  const title = f.fileName.trim() || f.id,
    bbCommentId = f.commentId ? cp.comments[f.commentId]!.id : null;
  if (row.state !== "planned") {
    const found = (await p.attachments(target)).find((a) =>
      row.assetUrl
        ? a.url === row.assetUrl
        : a.metadata.sha256 === f.sha256 &&
          a.title === title &&
          (a.metadata.bbCommentId ?? null) === bbCommentId &&
          !Object.values(cp.files).some((other) => other.attachmentId === a.id),
    );
    if (found) {
      row.assetUrl = found.url;
      row.attachmentId = found.id.toLowerCase();
      row.state = "confirmed";
      p.flush();
      return;
    }
  }
  const write = { ...target, intent: row };
  if (!row.assetUrl) {
    const { organizationId, teamId } = target;
    const base64 = (await blob(root, f, p.signal)).toString("base64");
    row.assetUrl = await p.call(
      () =>
        p.api.dataUpload(
          { organizationId, teamId, filename: title, base64, contentType: contentType(f.mime) },
          p.ctx(target.organizationId),
        ),
      write,
    );
    row.state = "uploaded";
    p.flush();
  }
  const url = row.assetUrl;
  const result = await p.call(
    () =>
      p.api.dataAttachmentUpsert(
        {
          ...target,
          title,
          url,
          metadata: {
            size: f.sizeBytes,
            sha256: f.sha256!,
            ...(bbCommentId ? { bbCommentId } : {}),
          },
        },
        p.ctx(target.organizationId),
      ),
    write,
  );
  row.attachmentId = result.id.toLowerCase();
  row.state = "confirmed";
  p.flush();
}
async function files(
  p: Plane,
  target: Target,
  t: Task,
  cp: Checkpoint,
  { archive, root }: Awaited<ReturnType<typeof prepare>>,
) {
  const omitted: string[] = [];
  await serial(p, t.attachments, async (f) => {
    const row = cp.files[f.id]!;
    if (archive.has(f.id)) {
      omitted.push(
        JSON.stringify({
          id: f.id,
          fileName: f.fileName,
          sizeBytes: f.sizeBytes,
          sha256: f.sha256 ?? "missing",
          reason: f.oversize ? "oversize" : "missingBlob",
        }),
      );
      if (row.state !== "archived") {
        cp.files[f.id] = { state: "archived" };
        p.flush();
      }
      return;
    }
    await upload(p, target, cp, root, f);
  });
  if (omitted.length)
    await comment(
      p,
      target,
      cp.archiveNotes[t.id]!,
      "Attachments omitted from Linear. Export SHA-256 " +
        cp.exportDigest +
        "\n" +
        omitted.join("\n"),
    );
}
function unexpectedThreadError(e: unknown) {
  return (
    !(e && typeof e === "object" && "code" in e && e.code === "thread_not_found") &&
    !(e instanceof Error && /^thread not found(?:$|:)/iu.test(e.message))
  );
}
async function threads(
  p: Plane,
  target: Target,
  t: Task,
  cp: Checkpoint,
  base: string,
  deps: Deps,
) {
  await serial(p, t.threads, async ({ id, threadId, presetName }) => {
    const row = cp.threads[id]!;
    if (row.state === "confirmed" || row.state === "unresolvable") return;
    if (row.state === "unknown_outcome") {
      const found = (await p.attachments(target)).find(
        (a) =>
          a.url === row.url ||
          (a.metadata.bbKind === "thread" && a.metadata.bbThreadId === threadId),
      );
      if (found) {
        row.url = found.url;
        row.attachmentId = found.id.toLowerCase();
        row.state = "confirmed";
        p.flush();
        return;
      }
    }
    if (!row.url) {
      let projectId: string;
      try {
        projectId = (await deps.getThread(threadId)).projectId;
      } catch (e) {
        if (unexpectedThreadError(e)) throw e;
        row.state = "unresolvable";
        p.flush();
        return;
      }
      row.url =
        base.replace(/\/$/u, "") +
        "/projects/" +
        encodeURIComponent(projectId) +
        "/threads/" +
        encodeURIComponent(threadId);
    }
    const url = row.url;
    const result = await p.call(
      () =>
        p.api.dataAttachmentUpsert(
          {
            ...target,
            title: "bb thread",
            url,
            metadata: {
              bbKind: "thread",
              bbVersion: 1,
              bbThreadId: threadId,
              ...(presetName ? { bbPresetName: presetName } : {}),
            },
          },
          p.ctx(target.organizationId),
        ),
      { ...target, intent: row },
    );
    row.attachmentId = result.id.toLowerCase();
    row.state = "confirmed";
    p.flush();
  });
}
function manifest(plan: Plan, cp: Checkpoint, tasks: Task[]) {
  check(summary(cp, plan).complete, "Incomplete migration");
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return manifestSchema.parse({
    version: 1,
    export: {
      ...plan.export,
      migratedCount: plan.migrated.length,
      excludedCount: plan.excluded.length,
    },
    dependencies: plan.dependencies,
    tasks: [
      ...plan.excluded.map((t) => ({ ...t, aliases: [...t.aliases].sort() })),
      ...plan.migrated.map(({ teamKey, ...legacy }) => {
        const t = byId.get(legacy.legacyTaskId)!,
          i = cp.issues[t.id]!;
        check(i.identifier?.startsWith(teamKey + "-"), "Unexpected identifier");
        return {
          ...legacy,
          aliases: [...legacy.aliases].sort(),
          status: "migrated",
          issueId: i.id,
          identifier: i.identifier,
          url: i.url,
          comments: t.comments.map(({ id }) => ({
            legacyCommentId: id,
            commentId: cp.comments[id]!.id,
            origin: "unproven",
          })),
          files: t.attachments
            .filter((f) => cp.files[f.id]!.state !== "archived")
            .map(({ id }) => ({ legacyFileId: id, attachmentId: cp.files[id]!.attachmentId })),
        };
      }),
    ],
  });
}
function provenance(t: Task, c: Task["comments"][number]) {
  return (
    "Imported from " +
    t.key +
    ", " +
    (c.authorName || c.kind) +
    ", " +
    c.createdAt +
    (c.body.trim() ? "\n\n" + c.body : "")
  );
}
function threadBase(tasks: Task[], deps: Deps) {
  if (!tasks.some((t) => t.threads.length)) return "";
  const base = deps.appUrl();
  check(base && base.startsWith("https://") && URL.canParse(base), "HTTPS app URL required");
  return base;
}
const dueDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
async function apply(o: Apply, deps: Deps, state: ReturnType<typeof load>, p: Plane) {
  const { cp, targets, plan } = state;
  const input = await prepare(o, state, p.signal);
  const base = threadBase(input.tasks, deps);
  p.flush();
  const maps = await p.grants(plan);
  await serial(p, input.tasks, async (t) => {
    const { organizationId, teamId } = targets.get(t.id)!,
      team = { organizationId, teamId };
    const row = cp.issues[t.id]!,
      id = row.id;
    if (row.state !== "confirmed") {
      const date = dueDate.safeParse(t.dueDate);
      const fields = {
        title: t.title.trim() || t.key,
        description: t.description,
        stateId: maps.get(organizationId + "/" + teamId)![t.status]!,
        priority: ["none", "urgent", "high", "medium", "low"].indexOf(t.priority),
        parentId: t.parentId ? cp.issues[t.parentId]!.id : null,
        dueDate: date.success ? date.data.slice(0, 10) : null,
        sortOrder: t.position,
      };
      const existing = row.state === "unknown_outcome" ? await p.findIssue(team, id) : null;
      const issue =
        existing ??
        (await p.call(() => p.api.dataIssueCreate({ ...team, id, fields }, p.ctx(organizationId)), {
          organizationId,
          intent: row,
        }));
      check(issue.id === id && issue.team.id === teamId, "Issue mismatch");
      row.identifier = issue.identifier;
      row.url = issue.url;
      row.state = "confirmed";
      p.flush();
    }
    const target = { ...team, issueId: id };
    await serial(p, t.comments, (c) => comment(p, target, cp.comments[c.id]!, provenance(t, c)));
    await files(p, target, t, cp, input);
    await threads(p, target, t, cp, base, deps);
  });
  p.signal.throwIfAborted();
  save(o.manifest, manifest(plan, cp, input.tasks));
}
async function archiveIssue(p: Plane, target: Target, row: Checkpoint["issues"][string]) {
  // Only an interrupted create may be absent. A previously confirmed issue
  // must remain readable, even if it is no longer in the active issue list.
  if (row.state === "quarantining") {
    const issue = await p.findIssue(
      { organizationId: target.organizationId, teamId: target.teamId },
      row.id,
    );
    if (!issue) {
      check(!row.identifier, "missing_grant");
      return;
    }
    if (issue.archivedAt) return;
  }
  try {
    await p.archive(target, row);
  } catch (e) {
    if (
      row.identifier ||
      !missingGrant(e) ||
      (await p.findIssue({ organizationId: target.organizationId, teamId: target.teamId }, row.id))
    )
      throw e;
  }
}
async function quarantine(o: Quarantine, { cp, targets }: ReturnType<typeof load>, p: Plane) {
  check(cp.planDigest.slice(0, 12) === o["confirm-quarantine"], "Confirmation mismatch");
  await serial(p, Object.entries(cp.issues), async ([id, row]) => {
    if (row.state === "planned" || row.state === "quarantined") return;
    const { organizationId, teamId } = targets.get(id)!,
      team = { organizationId, teamId };
    await archiveIssue(p, { ...team, issueId: row.id }, row);
    row.state = "quarantined";
    p.flush();
  });
}
const running = new Set<string>();
// Reserve every key together before preflight yields. Both output roles share a namespace.
function reserve(o: Apply | Quarantine, digest: string) {
  const keys = [digest, o.checkpoint];
  if ("manifest" in o) keys.push(o.manifest);
  check(
    keys.every((key) => !running.has(key)),
    "Migration already running",
  );
  for (const key of keys) running.add(key);
  return keys;
}
// Pin both paths before validation so async preflight and atomic saves use the reserved names.
function canonicalPaths(o: Apply | Base | Quarantine) {
  const checkpoint = canonicalOutput(o.checkpoint);
  return "export" in o
    ? { ...o, checkpoint, manifest: canonicalOutput(o.manifest) }
    : { ...o, checkpoint };
}
export async function migrate(
  deps: Deps,
  options: Apply | Base | Quarantine,
  signal: AbortSignal = new AbortController().signal,
) {
  function output(exitCode: number, value: object, stderr = "") {
    return { exitCode, stdout: JSON.stringify(value, null, options.json ? 0 : 2) + "\n", stderr };
  }
  let locked: string[] = [];
  try {
    const o = canonicalPaths(options);
    const state = load(o);
    const { cp, plan } = state;
    if (!("export" in o) && !("confirm-quarantine" in o)) return output(0, summary(cp, plan));
    locked = reserve(o, cp.planDigest);
    const flush = () => save(o.checkpoint, checkpointSchema.parse(cp));
    const p = plane(deps.data, signal, o["max-wait-ms"] ?? 0, flush);
    try {
      signal.throwIfAborted();
      if ("export" in o) await apply(o, deps, state, p);
      else await quarantine(o, state, p);
      signal.throwIfAborted();
      return output(0, { status: "completed", ...summary(cp, plan) });
    } catch (e) {
      if (signal.aborted) return output(130, { status: "aborted", ...summary(cp, plan) });
      if (e instanceof Pause) {
        return output(2, {
          status: "paused_rate_limit",
          retryAfterMs: e.retryAfterMs,
          ...summary(cp, plan),
        });
      }
      throw e;
    }
  } catch (e) {
    const error = e instanceof Error ? e.message : "Migration failed";
    return output(1, { status: "failed", error }, error + "\n");
  } finally {
    for (const key of locked) running.delete(key);
  }
}
export function migrateApply(
  deps: Deps,
  o: Apply,
  signal: AbortSignal = new AbortController().signal,
) {
  return migrate(deps, o, signal);
}
