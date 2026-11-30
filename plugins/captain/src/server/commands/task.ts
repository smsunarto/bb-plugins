import { cliCommand } from "@get-bb/plugin-sdk";
import { crewTag, sinceTag } from "../../contract/rpc.ts";
import { captainCommentOnce, supersedeShipAsksOnClose } from "../asks.ts";
import { actingFor } from "../caller.ts";
import { resolveTask, tasksOrRefuse } from "../crew.ts";
import { guard, Refusal, render } from "../output.ts";
import { firstLine } from "../owners.ts";
import type { CrewReport } from "../store.ts";
import { TrackerError, type TrackerComment, type TrackerTaskPullRequests } from "../tracker.ts";
import { oneLine } from "./create.ts";
import { CAPTAIN_OPTION, JSON_OPTION, type CommandDeps } from "./deps.ts";

/** Statuses `task status` sets; the rest follow dispatch, verdicts and shipping. */
const SETTABLE = ["done", "canceled"] as const;
type Settable = (typeof SETTABLE)[number];

/** A comment as `bb tasks show --json` prints it, with `source` nested. */
function commentJson(comment: TrackerComment) {
  return {
    id: comment.id,
    body: comment.body,
    authorName: comment.authorName,
    createdAt: comment.createdAt ?? "",
    source: {
      kind: comment.kind,
      ...(comment.threadId === null ? {} : { threadId: comment.threadId }),
    },
    attachments: [...(comment.attachments ?? [])],
  };
}

/** A report from `crew_reports`: a `Final:` or `Blocked:` (`notify`) or a milestone. */
function reportJson(report: CrewReport) {
  return {
    threadId: report.threadId,
    commentId: report.commentId,
    firstLine: report.firstLine,
    notify: report.notify,
    createdAt: new Date(report.createdAt).toISOString(),
    delivery: report.delivery === null ? null : { ...report.delivery },
  };
}

/** Reports with each first line read from the comment it was posted as, kept once known. */
function withFirstLines(
  deps: CommandDeps,
  reports: readonly CrewReport[],
  comments: readonly TrackerComment[],
): CrewReport[] {
  const bodies = new Map(comments.map((comment) => [comment.id, comment.body]));
  return reports.map((report) => {
    if (report.firstLine !== null || report.commentId === null) return report;
    const body = bodies.get(report.commentId);
    if (body === undefined) return report;
    const line = firstLine(body);
    deps.store.setReportFirstLine(report.id, line);
    return { ...report, firstLine: line };
  });
}

const NO_PULL_REQUESTS: TrackerTaskPullRequests = { pullRequests: [], unavailableThreadIds: [] };

export function taskShowCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Show a task: its brief, status, comments, pull requests and crew reports",
    description:
      "--json prints what bb tasks show --json does for task, attachments, pullRequests and comments (each with source.threadId), plus reports[] from Captain's own record: every report and milestone, with each wake's delivery. Fetch a listed file with bb tasks attachment get <id> --out <path>.",
    positionals: [{ name: "task", required: true, description: "The task key, such as PLUG-14" }],
    options: { captain: CAPTAIN_OPTION, json: JSON_OPTION },
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain task show", json, async () => {
        const { captain } = await actingFor(deps, ctx, {
          captain: input.options.captain,
          crew: true,
          action: "read tasks",
        });
        const resolved = await tasksOrRefuse(() =>
          resolveTask(deps, captain, input.positionals.task),
        );
        if ("blocker" in resolved) throw new Refusal([resolved.blocker]);
        const { task } = resolved;
        const notes: string[] = [];
        const [comments, attachments, prs] = await tasksOrRefuse(() =>
          Promise.all([
            deps.tracker.listComments(task.id),
            deps.tracker.listAttachments(task.id),
            deps.tracker.listTaskPullRequests(task.id).catch((error: unknown) => {
              if (!(error instanceof TrackerError)) throw error;
              notes.push(`warning: pull requests not read: ${error.message}`);
              return NO_PULL_REQUESTS;
            }),
            // Carry the attached crew's reports from Tasks first, so a bb tasks
            // comment --notify-parent report shows at once. A failed carry shows
            // the stored reports with a warning rather than refusing the read.
            deps.tasks
              .taskThreads(task.id)
              .then((threads) => deps.issues.carryCrew(threads.map((thread) => thread.threadId)))
              .catch((error: unknown) => {
                if (!(error instanceof TrackerError)) throw error;
                notes.push(`warning: reports not synced: ${error.message}`);
              }),
          ]),
        );
        const reports = withFirstLines(deps, deps.store.reportsOfTask(task.id), comments);
        if (json) {
          return {
            exitCode: 0,
            stdout: `${JSON.stringify({
              ok: true,
              task,
              attachments,
              pullRequests: prs.pullRequests,
              pullRequestUnavailableThreadIds: prs.unavailableThreadIds,
              comments: comments.map(commentJson),
              reports: reports.map(reportJson),
            })}\n`,
            ...(notes.length === 0 ? {} : { stderr: `${notes.join("\n")}\n` }),
          };
        }
        const lines = [
          `${task.key}  ${task.status}  ${oneLine(task.title)}`,
          "",
          task.description?.trim() || "(no description)",
          "",
          `Comments (${comments.length})`,
          ...comments.map((comment) => {
            const files = (comment.attachments ?? []).map(
              (file) => `${file.id} ${oneLine(file.fileName)}`,
            );
            return `  ${comment.createdAt ?? ""}  ${oneLine(comment.authorName)}  ${oneLine(firstLine(comment.body))}${files.length === 0 ? "" : `  [${files.join(", ")}]`}`;
          }),
          `Reports (${reports.length})`,
          ...reports.map(
            (report) =>
              `  ${new Date(report.createdAt).toISOString()}  ${report.threadId}  ${report.notify ? (report.delivery?.state ?? "") : "milestone"}  ${oneLine(report.firstLine ?? "")}`,
          ),
          `Pull requests (${prs.pullRequests.length})`,
          ...prs.pullRequests.map((pr) => `  ${pr.state}  ${pr.url}  ${oneLine(pr.title)}`),
          ...(attachments.length === 0
            ? []
            : [
                `Attachments (${attachments.length})`,
                ...attachments.map((file) => `  ${file.id}  ${oneLine(file.fileName)}`),
              ]),
        ];
        return {
          exitCode: 0,
          stdout: `${lines.join("\n")}\n`,
          ...(notes.length === 0 ? {} : { stderr: `${notes.join("\n")}\n` }),
        };
      });
    },
  });
}

export function taskStatusCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Close a task as done or canceled",
    description:
      "Only the Captain or the user sets these; the other statuses follow dispatch, verdicts and shipping. --reason is posted on the task as a comment.",
    positionals: [
      { name: "task", required: true, description: "The task key, such as PLUG-14" },
      { name: "status", required: true, description: SETTABLE.join(" or ") },
    ],
    options: {
      reason: {
        type: "string",
        placeholder: "why",
        description: "Posted on the task as a comment",
      },
      captain: CAPTAIN_OPTION,
      json: JSON_OPTION,
    },
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain task status", json, async () => {
        const { captain } = await actingFor(deps, ctx, {
          captain: input.options.captain,
          action: "set a task's status",
        });
        const status = input.positionals.status.trim().toLowerCase();
        const blockers = (SETTABLE as readonly string[]).includes(status)
          ? []
          : [
              {
                reason: `${JSON.stringify(input.positionals.status)} is not a status this sets`,
                fix: `pass ${SETTABLE.join(" or ")}`,
              },
            ];
        const resolved = await tasksOrRefuse(() =>
          resolveTask(deps, captain, input.positionals.task),
        );
        if ("blocker" in resolved) blockers.push(resolved.blocker);
        if (blockers.length > 0 || !("task" in resolved)) throw new Refusal(blockers);
        const { task } = resolved;
        const updated = await tasksOrRefuse(() =>
          deps.tracker.updateTaskStatus({
            taskId: task.id,
            status: status as Settable,
            authorName: `${captain.name} Captain`,
          }),
        );
        const notes: string[] = [];
        const reason = input.options.reason?.trim() || null;
        if (reason !== null) {
          const label = status === "done" ? "Done" : "Canceled";
          const warning = await captainCommentOnce(deps, captain, task.id, `${label}: ${reason}`);
          if (warning !== null) notes.push(warning);
        }
        // A closed task has nothing left to ship.
        notes.push(...(await supersedeShipAsksOnClose(deps, captain, task, status)));
        deps.bb.rpc.experimental_invalidate(
          status === "done"
            ? [crewTag(captain.threadId), sinceTag(captain.threadId)]
            : [crewTag(captain.threadId)],
        );
        return render(
          [
            {
              id: task.key,
              ok: true,
              state: updated.status,
              data: { status: updated.status, was: task.status, reason },
            },
          ],
          json,
          notes,
        );
      });
    },
  });
}
