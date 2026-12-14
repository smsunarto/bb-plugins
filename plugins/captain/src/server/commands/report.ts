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

type Kind = { command: "report" | "milestone"; posts: string };
const REPORT: Kind = { command: "report", posts: "report" };
const MILESTONE: Kind = { command: "milestone", posts: "post milestones" };

/** The calling crew thread, its Captain, its task and the preset Tasks shows it under, or a refusal. */
async function boundCrew(
  deps: CommandDeps,
  ctx: PluginCliContext,
  address: string,
  kind: Kind,
  issue?: string,
): Promise<{ threadId: string; captain: Captain; task: TasksTask; presetName: string | null }> {
  const key = address.trim().toUpperCase();
  const fix = `run this from a crew thread bound to ${key}`;
  const refuse = (reason: string) => new Refusal([{ reason, fix }]);
  const threadId = ctx.threadId;
  if (threadId === undefined) throw refuse("not run from a bb thread");
  let acting;
  try {
    acting = await actingFor(deps, ctx, { crew: true, action: kind.posts });
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    throw new Refusal(error.blockers.map((blocker): Blocker => ({ reason: blocker.reason, fix })));
  }
  const { captain, crew } = acting;
  if (!crew)
    throw refuse(`${threadId} is the ${captain.name} Captain; only its crew ${kind.posts}`);
  const task = await requireTask(deps, captain, key, issue);
  // The thread's own crew stamp is the binding; a bare Tasks attachment grants nothing.
  const meta = (await listCrewMetadata(deps.bb, captain.threadId, [threadId])).get(threadId);
  if (meta === undefined) throw refuse(`${threadId} is not crew of the ${captain.name} Captain`);
  if ((deps.native ? meta.issueId : meta.taskId) !== task.id) {
    throw refuse(`${threadId} is not crew on ${task.key}; it works on ${meta.taskKey}`);
  }
  if (!deps.store.native) return legacyBinding(deps, captain, task, threadId, refuse);
  const role = deps.store.crewRole(threadId);
  const bound = deps.store.issueThreadsOf([threadId]).find((entry) => entry.taskId === task.id);
  if (
    !role ||
    role.captainId !== captain.threadId ||
    role.role !== meta.role ||
    bound?.captainId !== captain.threadId ||
    bound.role !== role.role
  )
    throw refuse("missing or conflicting local crew binding");
  return { threadId, captain, task, presetName: bound.presetName };
}

async function legacyBinding(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  threadId: string,
  refuse: (reason: string) => Refusal,
) {
  const role = deps.store.crewRole(threadId);
  const bound = deps.store.issueThreadsOf([threadId]).find((entry) => entry.taskId === task.id);
  const owner = role?.captainId ?? bound?.captainId ?? null;
  if (owner !== null && owner !== captain.threadId) {
    throw refuse(`${threadId} works on ${task.key} for another Captain (${owner})`);
  }
  // Attached crew stay crew while the task still lists them; crew not yet attached count too.
  const attached = await tasksOrRefuse(() =>
    tasksFor(deps.tasks, captain.threadId).taskThreads(task.id),
  );
  const row = attached.find((entry) => entry.threadId === threadId);
  if (row === undefined && !(role !== null && role.attachedAt === null)) {
    throw refuse(`${threadId} was detached from ${task.key}`);
  }
  return { threadId, captain, task, presetName: row?.presetName ?? bound?.presetName ?? null };
}

/** Post the body to the task as the crew thread, as `bb tasks comment` does from it. */
async function postComment(
  deps: CommandDeps,
  captainId: string,
  task: TasksTask,
  threadId: string,
  body: string,
  wake: string | null,
): Promise<string> {
  try {
    const { id } = await tasksFor(deps.tasks, captainId).createComment({
      taskId: task.id,
      body,
      ...(deps.store.native
        ? {
            evidence: {
              kind: wake === null ? ("milestone" as const) : ("report" as const),
              role: deps.store.crewRole(threadId)!.role,
              wake,
            },
          }
        : {}),
      author: `agent (${threadId})`,
      threadId,
    });
    return id;
  } catch (error) {
    if (!(error instanceof TasksError)) throw error;
    refuseWith(`not posted to ${task.key}: ${error.message}`, "rerun the same command");
  }
}

/** The line the command prints for where a wake stands. */
function deliveryDetail(delivery: ReportDelivery | null, captainId: string): string {
  switch (delivery?.state) {
    case "delivered":
      return `woke ${captainId}`;
    case "undeliverable":
      return `wake undeliverable: ${delivery.reason ?? "unknown"}`;
    default:
      return `wake pending${delivery?.reason === undefined ? "" : ` (${delivery.reason})`}; Captain retries it`;
  }
}

export function reportCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Post your Final: or Blocked: report on your task and wake your Captain",
    description: `Run it from the crew thread on the task. The first line starts with Final: or Blocked:; the wake carries it. The Captain retries a wake that fails, and the report shows as undeliverable once it gives up. ${ATTACH_HINT}`,
    positionals: [
      { name: "task", required: false, description: "Your task's key, such as PLUG-14" },
    ],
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
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain report", json, async () => {
        const { threadId, captain, task, presetName } = await boundCrew(
          deps,
          ctx,
          input.positionals.task ?? "",
          REPORT,
          input.options.issue,
        );
        return deps.store.withActivity(captain.threadId, async () => {
          const body = await textOption(
            deps,
            ctx,
            input.options.body,
            input.options["body-file"],
            "--body-stdin",
          );
          if (body.trim() === "") {
            refuseWith("the report is blank", "pass the report's text");
          }
          const commentId = await postComment(
            deps,
            captain.threadId,
            task,
            threadId,
            body,
            wakeLine({ taskKey: task.key, body, threadId, presetName }),
          );
          const firstLine = reportFirstLine(body);
          const report = deps.store.native
            ? deps.store.crewReport(deps.store.reportForComment(commentId)!)!
            : deps.store.postReport({
                threadId,
                taskId: task.id,
                taskKey: task.key,
                commentId,
                firstLine,
                createdAt: deps.now(),
                wake: {
                  captainId: captain.threadId,
                  text: wakeLine({ taskKey: task.key, body, threadId, presetName }),
                },
              });
          // Not tied to the caller: a send cut off by a disconnect may still land,
          // and a retry the check then sends would wake the Captain twice.
          const delivery = isOwnedReport(report)
            ? await deliverReport(deps, report)
            : report.delivery;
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
          return render([item], json, notes);
        });
      });
    },
  });
}

export function milestoneCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Post a progress note on your task; it wakes no one",
    description: `Run it from the crew thread on the task. A milestone does not count as your report. ${ATTACH_HINT}`,
    positionals: [
      { name: "task", required: false, description: "Your task's key, such as PLUG-14" },
    ],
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
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain milestone", json, async () => {
        const { threadId, captain, task } = await boundCrew(
          deps,
          ctx,
          input.positionals.task ?? "",
          MILESTONE,
          input.options.issue,
        );
        const body = input.options.body;
        if (body.trim() === "") {
          refuseWith("the milestone is blank", "pass --body with one line");
        }
        const commentId = await postComment(deps, captain.threadId, task, threadId, body, null);
        // A milestone changes no read: crew and task reads count notifying reports only.
        if (!deps.store.native)
          deps.store.postReport({
            threadId,
            taskId: task.id,
            taskKey: task.key,
            commentId,
            firstLine: reportFirstLine(body),
            createdAt: deps.now(),
            wake: null,
          });
        return render(
          [
            {
              id: task.key,
              ok: true,
              state: "posted",
              lead: commentId,
              data: { comment: commentId, thread: threadId },
            },
          ],
          json,
        );
      });
    },
  });
}
