import { cliCommand, type PluginCliContext } from "@get-bb/plugin-sdk";
import { actingFor, readCallerFile } from "../caller.ts";
import { resolveTask, tasksOrRefuse } from "../crew.ts";
import { DETACHED } from "../issues.ts";
import { guard, Refusal, render, type Item } from "../output.ts";
import type { Captain } from "../registry.ts";
import {
  deliverReport,
  isOwnedReport,
  refreshReportReads,
  reportFirstLine,
  wakeLine,
} from "../reports.ts";
import type { IssueThread, ReportDelivery } from "../store.ts";
import { TrackerError, type TrackerTask } from "../tracker.ts";
import { JSON_OPTION, type CommandDeps } from "./deps.ts";

/** Files stay on `bb tasks`, which uploads them on the caller's machine. */
const ATTACH_HINT = "To attach files, use bb tasks comment <key> --attach <path>.";

/** The calling crew thread, its Captain, the task and its binding, or a refusal. */
async function boundCrew(
  deps: CommandDeps,
  ctx: PluginCliContext,
  address: string,
  action: "report" | "post a milestone",
): Promise<{ threadId: string; captain: Captain; task: TrackerTask; binding: IssueThread }> {
  const threadId = ctx.threadId;
  if (threadId === undefined) {
    throw new Refusal([
      {
        reason: "not run from a bb thread; only a crew thread reports",
        fix: `run it in the crew thread on ${address}`,
      },
    ]);
  }
  const { captain, crew } = await actingFor(deps, ctx, { crew: true, action });
  if (!crew) {
    throw new Refusal([
      {
        reason: `${threadId} is the ${captain.name} Captain; only its crew ${action === "report" ? "report" : "post milestones"}`,
        fix: `note it on the task with bb tasks comment ${address} --body "<text>"`,
      },
    ]);
  }
  const resolved = await tasksOrRefuse(() => resolveTask(deps, captain, address));
  if ("blocker" in resolved) throw new Refusal([resolved.blocker]);
  const { task } = resolved;
  const find = () =>
    deps.store.issueThreadsOf([threadId]).filter((binding) => binding.liveStatus !== DETACHED);
  let bindings = find();
  if (!bindings.some((binding) => binding.taskId === task.id)) {
    // A binding Tasks holds but Captain has not read yet, such as an attach just made.
    await deps.issues.carryCrew([threadId]).catch((error: unknown) => {
      if (!(error instanceof TrackerError)) throw error;
    });
    bindings = find();
  }
  const binding = bindings.find((entry) => entry.taskId === task.id);
  if (binding === undefined) {
    const own = bindings.map((entry) => entry.taskKey);
    throw new Refusal([
      {
        reason: `${threadId} is not crew on ${task.key}${own.length === 0 ? "" : `; it works on ${own.join(", ")}`}`,
        fix:
          own.length === 0
            ? `report the need to the ${captain.name} Captain (${captain.threadId})`
            : `bb captain ${action === "report" ? "report" : "milestone"} ${own[0]} …`,
      },
    ]);
  }
  return { threadId, captain, task, binding };
}

/** Post the body to the task as the crew thread, as `bb tasks comment` does from it. */
async function postComment(
  deps: CommandDeps,
  task: TrackerTask,
  threadId: string,
  body: string,
): Promise<string> {
  try {
    const { id } = await deps.tracker.createComment({
      taskId: task.id,
      body,
      author: `agent (${threadId})`,
      threadId,
    });
    return id;
  } catch (error) {
    if (!(error instanceof TrackerError)) throw error;
    throw new Refusal([
      { reason: `not posted to ${task.key}: ${error.message}`, fix: "rerun the same command" },
    ]);
  }
}

function blankRefusal(): Refusal {
  return new Refusal([{ reason: "the body is blank", fix: "write the report first" }]);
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
      { name: "task", required: true, description: "Your task's key, such as PLUG-14" },
    ],
    options: {
      "body-file": {
        type: "string",
        placeholder: "path",
        description: "The report, read from the calling machine; the first line is the summary",
      },
      body: { type: "string", placeholder: "text", description: "A one-line report instead" },
      json: JSON_OPTION,
    },
    constraints: [{ kind: "exactly-one", options: ["body", "body-file"] }],
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain report", json, async () => {
        const { threadId, captain, task, binding } = await boundCrew(
          deps,
          ctx,
          input.positionals.task,
          "report",
        );
        const path = input.options["body-file"];
        const body =
          path === undefined
            ? (input.options.body ?? "")
            : await readCallerFile(deps.bb, ctx, path);
        if (body.trim() === "") throw blankRefusal();
        const commentId = await postComment(deps, task, threadId, body);
        const firstLine = reportFirstLine(body);
        const report = deps.store.postReport({
          threadId,
          taskId: task.id,
          taskKey: task.key,
          commentId,
          firstLine,
          createdAt: deps.now(),
          wake: {
            captainId: captain.threadId,
            text: wakeLine({
              taskKey: task.key,
              body,
              threadId,
              presetName: binding.presetName,
            }),
          },
        });
        refreshReportReads(deps.bb, captain.threadId);
        // Not tied to the caller: a send cut off by a disconnect may still land,
        // and a retry the check then sends would wake the Captain twice.
        const delivery = isOwnedReport(report)
          ? await deliverReport(deps, report)
          : report.delivery;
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
    },
  });
}

export function milestoneCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Post a progress note on your task; it wakes no one",
    description: `Run it from the crew thread on the task. A milestone does not count as your report. ${ATTACH_HINT}`,
    positionals: [
      { name: "task", required: true, description: "Your task's key, such as PLUG-14" },
    ],
    options: {
      body: { type: "string", required: true, placeholder: "text", description: "One line" },
      json: JSON_OPTION,
    },
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain milestone", json, async () => {
        const body = input.options.body;
        if (body.trim() === "") throw blankRefusal();
        const { threadId, captain, task } = await boundCrew(
          deps,
          ctx,
          input.positionals.task,
          "post a milestone",
        );
        const commentId = await postComment(deps, task, threadId, body);
        deps.store.postReport({
          threadId,
          taskId: task.id,
          taskKey: task.key,
          commentId,
          firstLine: reportFirstLine(body),
          createdAt: deps.now(),
          wake: null,
        });
        refreshReportReads(deps.bb, captain.threadId);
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
