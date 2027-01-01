import { randomUUID } from "node:crypto";
import { declarations, readReport } from "../report-files.ts";
import { call } from "../effects.ts";

import { ISSUE_OPTION, JSON_OPTION, textOption, type CommandDeps } from "./deps.ts";
import { cliCommand, type PluginCliContext } from "@get-bb/plugin-sdk";
import { actingFor, readCallerBytes } from "../caller.ts";
import {
  firstLine as summaryLine,
  isPassing,
  listCrewMetadata,
  ownedElsewhere,
  resolveTask,
  taskPrefix,
  tasksBlocker,
  tasksOrRefuse,
} from "../crew.ts";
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
import { errorMessage } from "../../core/errors.ts";
import { problem } from "../native-snapshots.ts";
import { crewBindings, settle } from "../starts.ts";
import { tasksFor, TasksError, type TasksTask } from "../tasks-client.ts";

import { basename } from "node:path";
import { z } from "zod";
import {
  digest,
  dropUpload,
  keepUpload,
  keptUpload,
  mirror,
  maxFile,
  priorIds,
  prune,
} from "../evidence-store.ts";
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
/** linear-agent's refusals under the names Captain has words for; the others keep their own. */
const REFUSALS: Partial<Record<string, string>> = {
  missing_grant: "unauthorized",
  uninstalled: "unauthorized",
  unknown_outcome: "timeout",
};
/** Upload one file and attach it to the task. A rerun uses an upload whose attachment was refused. */
async function upload(
  deps: CommandDeps,
  task: BoundTask,
  { fileName, bytes }: { fileName: string; bytes: Buffer },
  token: string,
  index: number,
) {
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
      outputSchema: z.discriminatedUnion("ok", [
        z.object({ ok: z.literal(true), value: z.unknown() }),
        z.object({
          ok: z.literal(false),
          code: z.string(),
          retryAfterMs: z.number().nullish().catch(null),
        }),
      ]),
    });
    if (result.ok) return result.value;
    const { code, retryAfterMs } = result;
    throw new TasksError(`Linear did not take ${fileName}: ${code}`, {
      cause: { code: REFUSALS[code] ?? code, message: code, retryAfterMs },
      timedOut: false,
    });
  }
  let url = await keptUpload(deps.bb, token, index);
  if (url === null) {
    url = z.url().parse(
      await call("dataUpload", {
        filename: fileName,
        contentType: "application/octet-stream",
        base64: bytes.toString("base64"),
      }),
    );
    await keepUpload(deps.bb, token, index, url);
  }
  return z.object({ id: z.uuid() }).parse(
    await call("dataAttachmentUpsert", {
      issueId: task.id,
      title: fileName,
      url,
      metadata: { size: bytes.length, sha256: digest(bytes) },
    }).catch(async (error: unknown) => {
      // Refused for good, so the rerun uploads the file anew.
      if (["rejected", "invalid"].includes(problem(error) ?? ""))
        await dropUpload(deps.bb, token, index);
      throw error;
    }),
  ).id;
}

async function attachFiles(
  deps: CommandDeps,
  crew: BoundCrew,
  token: string,
  body: string,
  files: Awaited<ReturnType<typeof readAttachments>>,
) {
  const { captain, threadId, task, outage } = crew;
  if (outage) throw outage;
  // A lost reply can leave only the journal. Its body owns the remote IDs even after eviction.
  const pending = deps.store.activeReportBody(captain.threadId, threadId, task.id, token);
  const recorded = pending === undefined ? undefined : declarations(pending).slice(-files.length);
  const ids = await priorIds(deps.bb, token);
  let wrote = false;
  try {
    for (const [i, file] of files.entries()) {
      const { fileName, bytes } = file;
      let id = recorded ? recorded[i] : ids[i];
      if (!id) {
        if (recorded) throw new Error("Missing attachment in pending report");
        id = await upload(deps, task, file, token, i);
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

function verifyCrewBinding(
  deps: CommandDeps,
  captain: Captain,
  task: BoundTask,
  threadId: string,
  metaRole: string,
  refuse: (reason: string) => Refusal,
) {
  const role = deps.store.crewRole(threadId);
  const bound = deps.store.issueThreadsOf([threadId]).find((entry) => entry.taskId === task.id);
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

/** The task a crew thread is bound to: from Linear, or as Captain knows it while Linear does not answer. */
type BoundTask = Pick<TasksTask, "id" | "key" | "organizationId" | "teamId">;

type BoundCrew = {
  threadId: string;
  captain: Captain;
  task: BoundTask;
  presetName: string | null;
  /** Why Linear did not give the task just now; it passes. */
  outage: TasksError | null;
};

/** The Linear team of a task key, by the Captain's repos, for a task Linear does not give now. */
function teamOf(captain: Captain, taskKey: string) {
  const repo = captain.repos.find((r) => r.linearTeamKey === taskPrefix(taskKey));
  return {
    organizationId: repo?.linearOrganizationId ?? undefined,
    teamId: repo?.linearTeamId ?? undefined,
  };
}

/** The task a key or ID names: from Linear, or by Captain's own record while Linear does not answer. */
async function reportedTask(
  deps: CommandDeps,
  captain: Captain,
  threadId: string,
  key: string,
  issue?: string,
): Promise<Pick<BoundCrew, "task" | "outage">> {
  const { threadId: captainId } = captain;
  try {
    const resolved = await deps.run(resolveTask(deps, captain, key, issue));
    if ("blocker" in resolved) throw new Refusal([resolved.blocker]);
    return { task: resolved.task, outage: null };
  } catch (error) {
    if (!(error instanceof TasksError) || !isPassing(error)) throw error;
    const bound = crewBindings(deps.store, captainId, threadId).find((b) =>
      issue === undefined ? b.taskKey === key : b.taskId === issue,
    );
    if (!bound) throw error;
    const { taskId: id, taskKey } = bound;
    const elsewhere = ownedElsewhere(deps.store, captainId, id);
    if (elsewhere) throw new Refusal([elsewhere]);
    return { task: { id, key: taskKey, ...teamOf(captain, taskKey) }, outage: error };
  }
}

/** The calling crew thread, its Captain, its task and the preset it was attached under, or a refusal. */
async function boundCrew(
  deps: CommandDeps,
  ctx: PluginCliContext,
  address: string,
  posts: string,
  issue?: string,
): Promise<BoundCrew> {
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
  // The thread's own crew stamp is the binding; a bare Tasks attachment grants nothing.
  const meta = (await deps.run(listCrewMetadata(deps.bb, captain.threadId, [threadId]))).get(
    threadId,
  );
  if (meta === undefined) throw refuse(`${threadId} is not crew of the ${captain.name} Captain`);
  // It can report before Captain has seen it, when bb's answer to the spawn is late or lost.
  const start = meta.start === undefined ? null : deps.store.crewStart(meta.start);
  if (start?.captainId === captain.threadId) {
    await deps
      .run(deps.taskGuard(start.taskId, () => settle(deps, start.id, { wake: true })))
      .catch((error: unknown) =>
        refuseWith(
          `bb cannot confirm ${threadId} right now: ${errorMessage(error)}`,
          "rerun the same command shortly",
        ),
      );
    deps.wakeCheck();
  }
  const { task, outage } = await deps.run(
    tasksOrRefuse(call(() => reportedTask(deps, captain, threadId, key, issue))),
  );
  if (meta.issueId !== task.id)
    throw refuse(`${threadId} is not crew on ${task.key}; it works on ${meta.taskKey}`);
  const presetName = verifyCrewBinding(deps, captain, task, threadId, meta.role, refuse);
  return { threadId, captain, task, presetName, outage };
}

/**
 * Post the body to the task as the crew thread; the write journal records its
 * report. While Linear does not take it, the journal keeps a report, posts it
 * once and wakes the Captain then: `kept` says why. A milestone is refused.
 */
async function postAndRecord(
  deps: CommandDeps,
  crew: Omit<BoundCrew, "presetName">,
  body: string,
  wakeText: string | null,
  token: string = randomUUID(),
  obligationSeq = deps.store.obligation(crew.threadId),
) {
  const { threadId, captain, task, outage } = crew;
  const firstLine = reportFirstLine(body);
  const tasks = tasksFor(deps.tasks, captain.threadId);
  const comment = {
    body,
    evidence: {
      kind: wakeText === null ? ("milestone" as const) : ("report" as const),
      role: deps.store.crewRole(threadId)!.role,
      wake: wakeText,
      token,
      obligationSeq,
    },
    author: `agent (${threadId})`,
    threadId,
  };
  const refused = (error: unknown): never => {
    if (!(error instanceof TasksError)) throw error;
    return refuseWith(`not posted to ${task.key}: ${error.message}`, "rerun the same command");
  };
  try {
    if (outage) throw outage;
    const { id: commentId } = await tasks.createComment({ taskId: task.id, ...comment });
    const report =
      wakeText === null ? null : deps.store.crewReport(deps.store.reportForComment(commentId)!)!;
    return { commentId, firstLine, report, kept: null };
  } catch (error) {
    if (wakeText === null || !(error instanceof TasksError) || !isPassing(error))
      return refused(error);
    try {
      tasks.reserveReport(task, comment);
    } catch (cause) {
      return refused(cause);
    }
    return { commentId: null, firstLine, report: null, kept: tasksBlocker(error).reason };
  }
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
        const { commentId, firstLine, report, kept } = await deps.run(
          deps.taskGuard("report:" + threadId, () =>
            call(async () => {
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
                    kept: null,
                  };
                }
                // An attachment's ID is Linear's, and the report names it.
                body = await attachFiles(deps, crew, token, body, files).catch((error: unknown) => {
                  if (!(error instanceof TasksError)) throw error;
                  const { reason, fix } = tasksBlocker(error);
                  return refuseWith(
                    `not posted to ${task.key}, its files go to Linear first: ${reason}`,
                    `${fix}; then rerun the same command, which keeps the files already uploaded, or report without the files`,
                  );
                });
              }
              const wakeText = wakeLine({ token, taskKey: task.key, body, threadId, presetName });
              return postAndRecord(deps, crew, body, wakeText, token, seq);
            }),
          ),
        );
        if (kept !== null) {
          deps.wakeCheck();
          refreshReportReads(deps.bb, captain.threadId);
          const item: Item = {
            id: task.key,
            ok: true,
            state: "kept",
            lead: threadId,
            detail: `Linear has not taken it yet: ${kept}; Captain posts it and wakes ${captain.threadId} once, do not report again`,
            data: { comment: null, thread: threadId, captain: captain.threadId, firstLine },
          };
          return render([item], options.json);
        }
        // Not tied to the caller: a send cut off by a disconnect may still land,
        // and a retry the check then sends would wake the Captain twice.
        const delivery =
          report && isOwnedReport(report)
            ? await deps.run(deliverReport(deps, report))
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
            lead: commentId ?? "-",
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
