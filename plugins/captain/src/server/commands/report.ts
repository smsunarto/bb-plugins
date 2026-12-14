import { ISSUE_OPTION, JSON_OPTION, requireTask, textOption, type CommandDeps } from "./deps.ts";
import { cliCommand, type PluginCliContext } from "@get-bb/plugin-sdk";
import { actingFor } from "../caller.ts";
import { listCrewMetadata, tasksOrRefuse } from "../crew.ts";
import { guard, Refusal, render, type Blocker, type Item, refuseWith } from "../output.ts";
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

/** Files stay on `bb tasks`, which uploads them on the caller's machine. */
const ATTACH_HINT =
  "To attach files, use bb tasks attachment add <key-or-comment-id> --file <path>.";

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

/** Post the body to the task as the crew thread, as `bb tasks comment` does from it. */
async function postAndRecord(
  deps: CommandDeps,
  crew: { threadId: string; captain: Captain; task: TasksTask },
  body: string,
  wakeText: string | null,
) {
  const { threadId, captain, task } = crew;
  let commentId: string;
  try {
    ({ id: commentId } = await tasksFor(deps.tasks, captain.threadId).createComment({
      taskId: task.id,
      body,
      ...(deps.store.native
        ? {
            evidence: {
              kind: wakeText === null ? ("milestone" as const) : ("report" as const),
              role: deps.store.crewRole(threadId)!.role,
              wake: wakeText,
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
  const firstLine = reportFirstLine(body);
  const report = deps.store.native
    ? wakeText === null
      ? null
      : deps.store.crewReport(deps.store.reportForComment(commentId)!)!
    : deps.store.postReport({
        threadId,
        taskId: task.id,
        taskKey: task.key,
        commentId,
        firstLine,
        createdAt: deps.now(),
        wake: wakeText === null ? null : { captainId: captain.threadId, text: wakeText },
      });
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

export function reportCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Post your Final: or Blocked: report on your task and wake your Captain",
    description: `Run it from the crew thread on the task. The first line starts with Final: or Blocked:; the wake carries it. The Captain retries a wake that fails, and the report shows as undeliverable once it gives up. ${ATTACH_HINT}`,
    positionals: [TASK_POS],
    options: {
      issue: ISSUE_OPTION,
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
    run: ({ positionals, options }, ctx) =>
      guard("captain report", options.json, async () => {
        const crew = await boundCrew(deps, ctx, positionals.task ?? "", "report", options.issue);
        const { threadId, captain, task, presetName } = crew;
        return deps.store.withActivity(captain.threadId, async () => {
          const body = await textOption(
            deps,
            ctx,
            options.body,
            options["body-file"],
            "--body-stdin",
          );
          if (body.trim() === "") refuseWith("the report is blank", "pass the report's text");
          const wakeText = wakeLine({ taskKey: task.key, body, threadId, presetName });
          const { commentId, firstLine, report } = await postAndRecord(deps, crew, body, wakeText);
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
      }),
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
    run: ({ positionals, options }, ctx) =>
      guard("captain milestone", options.json, async () => {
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
      }),
  });
}
