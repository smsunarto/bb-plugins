import { createHash, randomUUID } from "node:crypto";
import { declarations, readReport, imageOffsets, originalMarkdown } from "../report-files.ts";

import { ISSUE_OPTION, JSON_OPTION, requireTask, textOption, type CommandDeps } from "./deps.ts";
import { cliCommand, type PluginCliContext } from "@get-bb/plugin-sdk";
import { actingFor, readCallerBytes } from "../caller.ts";
import { firstLine as summaryLine, listCrewMetadata, tasksOrRefuse } from "../crew.ts";
import { Refusal, render, type Blocker, type Item, refuseWith } from "../output.ts";
import type { Captain } from "../registry.ts";
import {
  deliverReport,
  isOwnedReport,
  refreshReportReads,
  reportFirstLine,
  wakeLine,
} from "../reports.ts";
import type { ReportDelivery } from "../store.ts";
import { tasksFor, TasksError, type TasksTask } from "../tasks-client.ts";

import { basename } from "node:path";
import { z } from "zod";
import { digest, mirror, maxFile, priorIds, prune } from "../evidence-store.ts";
const ATTACH_HINT =
  "Attach evidence with bb captain report <key> --body-file <path> --attach <path>. Repeat --attach for each file.";

async function readAttachments(deps: CommandDeps, ctx: PluginCliContext, paths: string[]) {
  if (paths.length > 12) refuseWith("Too many attachments", "pass at most 12 files");
  const files: { fileName: string; bytes: Buffer; hash: string }[] = [];
  for (const path of paths) {
    const fileName = basename(path);
    const bytes = await readCallerBytes(deps.bb, ctx, path, maxFile);
    if (!bytes.length || /[\\\r\n]/u.test(fileName))
      refuseWith("Empty file or invalid filename", "pass a non-empty file with a single-line name");
    files.push({ fileName, bytes, hash: digest(bytes) });
  }
  return files;
}
async function upload(deps: CommandDeps, task: TasksTask, fileName: string, bytes: Buffer) {
  const { organizationId, teamId } = task;
  if (!organizationId || !teamId) throw new Error("Missing task scope");
  const scope = { organizationId, teamId };
  async function call(
    method: string,
    args: Record<string, string | { size: number; sha256: string }>,
  ) {
    const result = await deps.bb.sdk.plugins.callRpc({
      pluginId: "linear-agent",
      method,
      input: { ...scope, ...args },
      signal: AbortSignal.timeout(30000),
      outputSchema: z.object({ ok: z.literal(true), value: z.unknown() }),
    });
    return result.value;
  }
  const url = z.url().parse(
    await call("dataUpload", {
      filename: fileName,
      contentType: "application/octet-stream",
      base64: bytes.toString("base64"),
    }),
  );
  return z.object({ id: z.uuid() }).parse(
    await call("dataAttachmentUpsert", {
      issueId: task.id,
      title: fileName,
      url,
      metadata: { size: bytes.length, sha256: digest(bytes) },
    }),
  ).id;
}

async function attachFiles(
  deps: CommandDeps,
  crew: { threadId: string; captain: Captain; task: TasksTask },
  token: string,
  body: string,
  files: Awaited<ReturnType<typeof readAttachments>>,
) {
  const { captain, threadId, task } = crew;
  // A lost reply can leave only the journal. Its body owns the remote IDs even after eviction.
  const pending = deps.store.native
    ? deps.store.activeReportBody(captain.threadId, threadId, task.id, token)
    : undefined;
  const recorded = pending === undefined ? undefined : declarations(pending).slice(-files.length);
  const ids = await priorIds(deps.bb, token);
  let wrote = false;
  try {
    for (const [i, { fileName, bytes }] of files.entries()) {
      let id = recorded ? recorded[i] : ids[i];
      if (!id) {
        if (recorded) throw new Error("Missing attachment in pending report");
        // The v1 reconciliation key includes the body, so IDs must survive mirror eviction.
        id = deps.store.native
          ? await upload(deps, task, fileName, bytes)
          : "cap_" + digest(Buffer.from(token + ":" + i)).slice(0, 32);
      }
      if (ids[i] !== id) {
        wrote = true;
        await mirror(deps.bb, token, id, fileName, bytes, i);
      }
      body += "\nAttachments: " + id + " " + fileName;
    }
    if (pending !== undefined && pending !== body) throw new Error("Pending report body mismatch");
    return body;
  } finally {
    if (wrote)
      await prune(deps.bb, token, deps.store).catch(() =>
        deps.bb.log.warn("Evidence cleanup failed"),
      );
  }
}

async function verifyCrewBinding(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  threadId: string,
  metaRole: string,
  refuse: (reason: string) => Refusal,
) {
  const role = deps.store.crewRole(threadId);
  const bound = deps.store.issueThreadsOf([threadId]).find((entry) => entry.taskId === task.id);
  if (deps.store.native) {
    if (
      !role ||
      role.captainId !== captain.threadId ||
      role.role !== metaRole ||
      bound?.captainId !== captain.threadId ||
      bound.role !== role.role
    )
      throw refuse("missing or conflicting local crew binding");
    return bound.presetName;
  }
  const owner = role?.captainId ?? bound?.captainId ?? null;
  if (owner !== null && owner !== captain.threadId)
    throw refuse(`${threadId} works on ${task.key} for another Captain (${owner})`);
  // Attached crew stay crew while the task still lists them; crew not yet attached count too.
  const row = (
    await tasksOrRefuse(() => tasksFor(deps.tasks, captain.threadId).taskThreads(task.id))
  ).find((entry) => entry.threadId === threadId);
  if (row === undefined && !(role !== null && role.attachedAt === null))
    throw refuse(`${threadId} was detached from ${task.key}`);
  return row?.presetName ?? bound?.presetName ?? null;
}

/** The calling crew thread, its Captain, its task and the preset Tasks shows it under, or a refusal. */
async function boundCrew(
  deps: CommandDeps,
  ctx: PluginCliContext,
  address: string,
  posts: string,
  issue?: string,
): Promise<{ threadId: string; captain: Captain; task: TasksTask; presetName: string | null }> {
  const key = address.trim().toUpperCase();
  const fix = `run this from a crew thread bound to ${key}`;
  const refuse = (reason: string) => new Refusal([{ reason, fix }]);
  const threadId = ctx.threadId;
  if (threadId === undefined) throw refuse("not run from a bb thread");
  let acting;
  try {
    acting = await actingFor(deps, ctx, { crew: true, action: posts });
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    throw new Refusal(error.blockers.map((b): Blocker => ({ reason: b.reason, fix })));
  }
  const { captain, crew } = acting;
  if (!crew) throw refuse(`${threadId} is the ${captain.name} Captain; only its crew ${posts}`);
  const task = await requireTask(deps, captain, key, issue);
  // The thread's own crew stamp is the binding; a bare Tasks attachment grants nothing.
  const meta = (await listCrewMetadata(deps.bb, captain.threadId, [threadId])).get(threadId);
  if (meta === undefined) throw refuse(`${threadId} is not crew of the ${captain.name} Captain`);
  if ((deps.native ? meta.issueId : meta.taskId) !== task.id)
    throw refuse(`${threadId} is not crew on ${task.key}; it works on ${meta.taskKey}`);
  const presetName = await verifyCrewBinding(deps, captain, task, threadId, meta.role, refuse);
  return { threadId, captain, task, presetName };
}

async function recoverLegacy(
  deps: CommandDeps,
  key: string,
  crew: { threadId: string; captain: Captain; task: TasksTask },
  body: string,
) {
  const { threadId, captain, task } = crew;
  // Tasks v1 assigns comment IDs. Remember matching IDs before sending so
  // a lost reply cannot mistake an earlier obligation for this one.
  const offsets = imageOffsets(body);
  const matches = (await tasksFor(deps.tasks, captain.threadId).listComments(task.id))
    .filter(
      (c) =>
        c.kind === "agent" && c.threadId === threadId && originalMarkdown(c.body, offsets) === body,
    )
    .map((c) => c.id);
  const prior = deps.store.reserveReport(key, matches);
  if (prior) {
    const previous = new Set(prior);
    const recorded = deps.store.reportsByComment(matches);
    const added = matches.filter((id) => !previous.has(id) && !recorded.has(id));
    if (added.length > 1) refuseWith("ambiguous report retry", "check the task comments");
    return added[0];
  }
  return undefined;
}
/** Post the body to the task as the crew thread, as `bb tasks comment` does from it. */
async function postAndRecord(
  deps: CommandDeps,
  crew: { threadId: string; captain: Captain; task: TasksTask },
  body: string,
  wakeText: string | null,
  token: string = randomUUID(),
  obligationSeq = deps.store.obligation(crew.threadId),
) {
  const { threadId, captain, task } = crew;
  const key = createHash("sha256")
    .update(JSON.stringify([captain.threadId, threadId, task.id, obligationSeq, body]))
    .digest("hex");
  const legacy = wakeText !== null && !deps.store.native;
  const firstLine = reportFirstLine(body);
  let commentId: string | undefined;
  try {
    if (legacy) {
      const report = deps.store.reportBySubmission(key);
      if (report) return { report, commentId: report.commentId!, firstLine };
      commentId = await recoverLegacy(deps, key, crew, body);
    }
    if (!commentId)
      ({ id: commentId } = await tasksFor(deps.tasks, captain.threadId).createComment({
        taskId: task.id,
        body,
        ...(deps.store.native
          ? {
              evidence: {
                kind: wakeText === null ? ("milestone" as const) : ("report" as const),
                role: deps.store.crewRole(threadId)!.role,
                wake: wakeText,
                token,
                obligationSeq,
              },
            }
          : {}),
        author: `agent (${threadId})`,
        threadId,
      }));
  } catch (error) {
    if (!(error instanceof TasksError)) throw error;
    refuseWith(`not posted to ${task.key}: ${error.message}`, "rerun the same command");
  }

  const report = deps.store.native
    ? wakeText === null
      ? null
      : deps.store.crewReport(deps.store.reportForComment(commentId)!)!
    : deps.store.postReport({
        token,
        declared: JSON.stringify(declarations(body)),
        imageOffsets: imageOffsets(body),
        bodyHash: createHash("sha256").update(body).digest("hex"),
        ...(wakeText && { submission: key }),
        threadId,
        taskId: task.id,
        taskKey: task.key,
        commentId,
        firstLine,
        createdAt: deps.now(),
        wake: wakeText === null ? null : { captainId: captain.threadId, text: wakeText },
      });
  if (legacy) deps.store.finishReport(key);
  return { commentId, firstLine, report };
}

/** The line the command prints for where a wake stands. */
const deliveryDetail = (d: ReportDelivery | null, captainId: string) =>
  d?.state === "delivered"
    ? `woke ${captainId}`
    : d?.state === "undeliverable"
      ? `wake undeliverable: ${d.reason ?? "unknown"}`
      : `wake pending${d?.reason === undefined ? "" : ` (${d.reason})`}; Captain retries it`;

const TASK_POS = {
  name: "task",
  required: false,
  description: "Your task's key, such as PLUG-14",
} as const;

// Reject status statements without limiting which verbs a request may start with.
function statusClause(action: string) {
  // These take a bare clause as their object ("Confirm CI is green").
  if (/^(?:please\s+)?(?:confirm|verify|check|ensure|validate|make sure)\s/iu.test(action))
    return false;
  const [main] = action.split(
    /\b(?:if|whether|that|when|why|how|where|which|who|until|before|after)\b/iu,
  );
  return /^\S+(?:\s+\S+){0,3}\s+(?:is|are|was|were|has|have|had|does|did|cannot|can[’']t|won[’']t|failed(?=$|[.!,:]| with | because | to )|fails|expired|timed out|requires|needs)\b/iu.test(
    main ?? "",
  );
}
export function reportCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Post your Final: or Blocked: report on your bound issue and wake your Captain",
    description: `Run it from the crew thread on the task. The first line starts with Final: or Blocked:; the wake carries it. The Captain retries a wake that fails, and the report shows as undeliverable once it gives up. ${ATTACH_HINT}

key="<task-key>"
cat > "$BB_THREAD_STORAGE/report.md" <<'EOF'
Final: <what is done>

<detail>
EOF
bb captain report "$key" --body-file "$BB_THREAD_STORAGE/report.md"`,
    positionals: [TASK_POS],
    options: {
      issue: ISSUE_OPTION,
      attach: {
        type: "string",
        repeatable: true,
        description: "Attach a local file (12 files, 10 MiB each)",
      },
      file: { type: "string", repeatable: true, description: "Alias for --attach" },
      "body-file": {
        type: "string",
        placeholder: "path",
        description: "Read the report from this UTF-8 file on the calling machine",
      },
      body: {
        type: "string",
        stdin: true,
        placeholder: "text",
        description: "A one-line report instead",
      },
      json: JSON_OPTION,
    },
    constraints: [{ kind: "exactly-one", options: ["body", "body-file"] }],
    run: async ({ positionals, options }, ctx) => {
      const crew = await boundCrew(deps, ctx, positionals.task ?? "", "report", options.issue);
      const { threadId, captain, task, presetName } = crew;
      return deps.store.withActivity(captain.threadId, async () => {
        let body = await textOption(deps, ctx, options.body, options["body-file"], "--body-stdin");
        if (body.trim() === "") refuseWith("the report is blank", "pass the report's text");
        const line = summaryLine(body);
        if (!/^(Final|Blocked):[ \t]+\S/u.test(line))
          refuseWith(
            "Expected Final: or Blocked: followed by a nonempty summary",
            "start with Final: <result> or Blocked: <action>",
          );
        if (line.startsWith("Blocked:")) {
          const action = line.slice(8).trim();
          if (
            [...action].length > 80 ||
            statusClause(action) ||
            /^(?:I|we|it|the|this|my|waiting|blocked|unable|there|cannot|can you|need|needs|missing|no|not)\b|\?$/iu.test(
              action,
            )
          )
            refuseWith(
              "Blocked: needs an imperative of at most 80 characters",
              "name the action, e.g. Blocked: Choose a target",
            );
        }
        const paths = [...(options.attach ?? []), ...(options.file ?? [])];
        const files = await readAttachments(deps, ctx, paths);
        const seq = deps.store.obligation(threadId);
        const { commentId, firstLine, report } = await deps.taskGuard(
          "report:" + threadId,
          async () => {
            // Bind retries to the same files and assignment, even across an interrupted comment.
            const token = files.length
              ? digest(
                  Buffer.from(
                    JSON.stringify([
                      captain.threadId,
                      threadId,
                      task.id,
                      seq,
                      body,
                      files.map((f) => [f.fileName, f.hash]),
                    ]),
                  ),
                )
              : randomUUID();
            if (files.length) {
              // The durable submission outlives the local evidence cache.
              const saved = deps.store.reportByToken(captain.threadId, token);
              if (saved) {
                if (saved.threadId !== threadId || saved.taskId !== task.id || !saved.commentId)
                  throw new Error("Conflicting report token");
                return {
                  commentId: saved.commentId,
                  firstLine: saved.firstLine,
                  report: deps.store.crewReport(saved.id)!,
                };
              }
              body = await attachFiles(deps, crew, token, body, files);
            }
            const wakeText = wakeLine({ token, taskKey: task.key, body, threadId, presetName });
            return postAndRecord(deps, crew, body, wakeText, token, seq);
          },
        );
        // Not tied to the caller: a send cut off by a disconnect may still land,
        // and a retry the check then sends would wake the Captain twice.
        const delivery =
          report && isOwnedReport(report)
            ? await deliverReport(deps, report)
            : (report?.delivery ?? null);
        refreshReportReads(deps.bb, captain.threadId);
        const undeliverable = delivery?.state === "undeliverable";
        const item: Item = {
          id: task.key,
          ok: !undeliverable,
          state: "reported",
          lead: commentId,
          detail: deliveryDetail(delivery, captain.threadId),
          data: {
            token: report?.token ?? null,
            comment: commentId,
            thread: threadId,
            captain: captain.threadId,
            firstLine,
            delivery: delivery === null ? null : { ...delivery },
          },
        };
        const notes = undeliverable
          ? [
              `reported on ${task.key} as ${commentId}, but the wake is undeliverable; do not re-post the report`,
            ]
          : [];
        return render([item], options.json, notes);
      });
    },
  });
}

export function milestoneCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Post a progress note on your task; it wakes no one",
    description: `Run it from the crew thread on the task. A milestone does not count as your report. ${ATTACH_HINT}`,
    positionals: [TASK_POS],
    options: {
      issue: ISSUE_OPTION,
      body: {
        type: "string",
        required: true,
        stdin: true,
        placeholder: "text",
        description: "One line",
      },
      json: JSON_OPTION,
    },
    run: async ({ positionals, options }, ctx) => {
      const crew = await boundCrew(
        deps,
        ctx,
        positionals.task ?? "",
        "post milestones",
        options.issue,
      );
      if (options.body.trim() === "")
        refuseWith("the milestone is blank", "pass --body with one line");
      // A milestone changes no read: crew and task reads count notifying reports only.
      const { commentId } = await postAndRecord(deps, crew, options.body, null);
      return render(
        [
          {
            id: crew.task.key,
            ok: true,
            state: "posted",
            lead: commentId,
            data: { comment: commentId, thread: crew.threadId },
          },
        ],
        options.json,
      );
    },
  });
}

const placing = (images: string[]) =>
  images.length
    ? ["", "To show an image in an ask, a note or a ship reason, paste its line there:", ...images]
    : [];

export function reportShowCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Read one report from its wake token",
    positionals: [{ name: "token", required: false, description: "Report token from the wake" }],
    options: { json: JSON_OPTION },
    run: async ({ positionals, options }, ctx) => {
      const { captain } = await actingFor(deps, ctx, { action: "read reports" });
      const report = await readReport(deps, captain.threadId, positionals.token ?? "").finally(() =>
        refreshReportReads(deps.bb, captain.threadId),
      );
      const images = report.attachments.flatMap((a) => a.markdown ?? []);
      return {
        exitCode: 0,
        stdout:
          (options.json
            ? JSON.stringify(report)
            : [report.body, ...report.attachments.map((a) => a.fetch), ...placing(images)].join(
                "\n",
              )) + "\n",
      };
    },
  });
}
