import {
  recordOutcome,
  ISSUE_OPTION,
  CAPTAIN_JSON_OPTIONS,
  requireTask,
  runCaptainCommand,
  TASK_KEY_POSITIONAL,
  type CommandDeps,
} from "./deps.ts";
import { taskDetailUrl } from "../../contract/task-url.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { crewTag } from "../../contract/rpc.ts";
import { captainCommentOnce, supersedeShipAsksOnClose } from "../asks.ts";
import { firstLine, resolveTask, tasksOrRefuse } from "../crew.ts";
import { ownedTasks } from "../overview.ts";
import { Refusal, render, refuseWith } from "../output.ts";
import {
  OPEN_STATUSES,
  TasksError,
  type TasksComment,
  type TasksTaskPullRequests,
  tasksFor,
} from "../tasks-client.ts";
import type { CrewReport } from "../store.ts";
import { oneLine, PRIORITIES } from "./create.ts";

/** Statuses `task status` sets; the rest follow dispatch, verdicts and shipping. */
const SETTABLE = ["done", "canceled"] as const;
type Settable = (typeof SETTABLE)[number];

/** A comment as `bb tasks show --json` prints it, with `source` nested. */
const commentJson = (c: TasksComment) => ({
  id: c.id,
  ...(c.parentId === undefined ? {} : { parentId: c.parentId }),
  body: c.body,
  authorName: c.authorName,
  createdAt: c.createdAt ?? "",
  source: {
    kind: c.kind,
    ...(c.threadId === null && c.parentId === undefined ? {} : { threadId: c.threadId }),
  },
  attachments: [...(c.attachments ?? [])],
});

/** A report from `crew_reports`: a `Final:` or `Blocked:` (`notify`) or a milestone. */
const reportJson = (r: CrewReport) => ({
  token: r.token,
  threadId: r.threadId,
  commentId: r.commentId,
  firstLine: r.firstLine,
  notify: r.notify,
  createdAt: new Date(r.createdAt).toISOString(),
  delivery: r.delivery === null ? null : { ...r.delivery },
});

/** Reports with each first line read from the comment it was posted as, kept once known. */
function withFirstLines(
  deps: CommandDeps,
  reports: readonly CrewReport[],
  comments: readonly TasksComment[],
): CrewReport[] {
  const bodies = new Map(comments.map((c) => [c.id, c.body]));
  return reports.map((r) => {
    const body = r.firstLine === null && r.commentId !== null ? bodies.get(r.commentId) : undefined;
    if (body === undefined) return r;
    const line = firstLine(body);
    deps.store.setReportFirstLine(r.id, line);
    return { ...r, firstLine: line };
  });
}

/** The order `task list` prints: work nearest done first, as the Overview ranks it. */
const LIST_ORDER: readonly string[] = [...OPEN_STATUSES].reverse();
const rankOf = (order: readonly string[], value: string) => {
  // A value outside the order, such as a priority newer than this list, sorts last.
  const index = order.indexOf(value);
  return index === -1 ? order.length : index;
};

/** `--status` as a list of open statuses, every one when absent; an unknown status refuses. */
function parseStatuses(option: string | undefined): string[] {
  if (option === undefined) return [...OPEN_STATUSES];
  const asked = [
    ...new Set(
      option
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
  ];
  const unknown = asked.filter((s) => !(OPEN_STATUSES as readonly string[]).includes(s));
  if (asked.length > 0 && unknown.length === 0) return asked;
  refuseWith(
    asked.length === 0
      ? "--status names no status"
      : `${unknown.map((s) => JSON.stringify(s)).join(", ")} is not an open status`,
    `pass any of ${OPEN_STATUSES.join(",")}, comma-separated`,
  );
}

export function taskListCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "List this Captain's own open tasks: key, status, priority and title",
    description:
      "The tasks on this Captain's Overview, never another Captain's, read from Tasks by the ids this Captain recorded. Nearest done first, then by priority, then most recently updated. --json prints tasks[] with key, status, priority, title (exactly as stored) and updatedAt.",
    options: {
      status: {
        type: "string",
        placeholder: "backlog,todo",
        description: `Only these statuses, comma-separated; default every open one (${OPEN_STATUSES.join(", ")})`,
      },
      ...CAPTAIN_JSON_OPTIONS,
    },
    run: ({ options }, ctx) =>
      runCaptainCommand(deps, "captain task list", ctx, options, async ({ captain }) => {
        const statuses = parseStatuses(options.status);
        const read = await tasksOrRefuse(() => ownedTasks(deps, captain.threadId, statuses));
        const tasks = read.tasks
          .map((t) => ({
            key: t.key,
            url: deps.native ? (t.url ?? null) : taskDetailUrl(t.key),
            status: t.status,
            priority: t.priority ?? "none",
            title: t.title,
            updatedAt: t.updatedAt,
          }))
          .sort(
            (a, b) =>
              rankOf(LIST_ORDER, a.status) - rankOf(LIST_ORDER, b.status) ||
              rankOf(PRIORITIES, a.priority) - rankOf(PRIORITIES, b.priority) ||
              (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
          );
        if (options.json)
          return {
            exitCode: 0,
            stdout: `${JSON.stringify({ ok: true, tasks, owners: "ready" })}\n`,
          };
        const lines =
          tasks.length === 0
            ? [`no ${statuses.join(" or ")} tasks`]
            : tasks.map((t) => `${t.key}  ${t.status}  ${t.priority}  ${oneLine(t.title)}`);
        return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
      }),
  });
}

const NO_PULL_REQUESTS: TasksTaskPullRequests = { pullRequests: [], unavailableThreadIds: [] };

export function taskShowCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Show a task: its brief, status, comments, pull requests and crew reports",
    description:
      "--json prints what bb tasks show --json does for task, attachments, pullRequests and comments (each with source.threadId), plus reports[] from Captain's own record: every report and milestone, with each wake's delivery. Fetch a listed file with bb tasks attachment get <id> --out <path>.",
    positionals: [{ ...TASK_KEY_POSITIONAL, required: false }],
    options: { ...CAPTAIN_JSON_OPTIONS, issue: ISSUE_OPTION },
    run: ({ positionals, options }, ctx) =>
      runCaptainCommand(
        deps,
        "captain task show",
        ctx,
        { ...options, crew: true, action: "read tasks" },
        async ({ captain }) => {
          const task = await requireTask(deps, captain, positionals.task ?? "", options.issue);
          const tasks = tasksFor(deps.tasks, captain.threadId);
          const notes: string[] = [];
          const files = await tasksOrRefuse(async () => tasks.allAttachments?.(task.id));
          const [comments, attachments, prs] = await tasksOrRefuse(() =>
            Promise.all([
              tasks.listComments(task.id, undefined, files),
              files?.filter((a) => !a.commentId) ?? tasks.listAttachments(task.id),
              tasks.listTaskPullRequests(task.id).catch((error: unknown) => {
                if (!(error instanceof TasksError)) throw error;
                notes.push(`warning: pull requests not read: ${error.message}`);
                return NO_PULL_REQUESTS;
              }),
              // Carry the attached crew's reports from Tasks first, so a bb tasks
              // comment --notify-parent report shows at once. A failed carry shows
              // the stored reports with a warning rather than refusing the read.
              deps.native
                ? undefined
                : tasks
                    .taskThreads(task.id)
                    .then((threads) =>
                      deps.issues.carryCrew(
                        threads.map((t) => t.threadId),
                        captain.threadId,
                      ),
                    )
                    .catch((error: unknown) => {
                      if (!(error instanceof TasksError)) throw error;
                      notes.push(`warning: reports not synced: ${error.message}`);
                    }),
            ]),
          );
          const reports = withFirstLines(deps, deps.store.reportsOfTask(task.id), comments);
          const stderr = notes.length === 0 ? {} : { stderr: `${notes.join("\n")}\n` };
          if (options.json) {
            return {
              exitCode: 0,
              stdout: `${JSON.stringify({
                ok: true,
                task: { ...task, url: deps.native ? (task.url ?? null) : taskDetailUrl(task.key) },
                attachments,
                pullRequests: prs.pullRequests,
                pullRequestUnavailableThreadIds: prs.unavailableThreadIds,
                comments: comments.map(commentJson),
                reports: reports.map(reportJson),
              })}\n`,
              ...stderr,
            };
          }
          const lines = [
            `${task.key}  ${task.status}  ${oneLine(task.title)}`,
            "",
            task.description?.trim() || "(no description)",
            "",
            `Comments (${comments.length})`,
            ...comments.map((c) => {
              const cf = (c.attachments ?? []).map((f) => `${f.id} ${oneLine(f.fileName)}`);
              return `  ${c.createdAt ?? ""}  ${oneLine(c.authorName)}  ${oneLine(firstLine(c.body))}${cf.length === 0 ? "" : `  [${cf.join(", ")}]`}`;
            }),
            `Reports (${reports.length})`,
            ...reports.map(
              (r) =>
                `  ${new Date(r.createdAt).toISOString()}  ${r.threadId}  ${r.notify ? (r.delivery?.state ?? "") : "milestone"}  ${oneLine(r.firstLine ?? "")}`,
            ),
            `Pull requests (${prs.pullRequests.length})`,
            ...prs.pullRequests.map((pr) => `  ${pr.state}  ${pr.url}  ${oneLine(pr.title)}`),
            ...(attachments.length === 0
              ? []
              : [
                  `Attachments (${attachments.length})`,
                  ...attachments.map((f) => `  ${f.id}  ${oneLine(f.fileName)}`),
                ]),
          ];
          return { exitCode: 0, stdout: `${lines.join("\n")}\n`, ...stderr };
        },
      ),
  });
}

export function taskStatusCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Close a task as done or canceled",
    description:
      "Only the Captain or the user sets these; the other statuses follow dispatch, verdicts and shipping. --reason is posted on the task as a comment.",
    positionals: [
      TASK_KEY_POSITIONAL,
      { name: "status", required: true, description: SETTABLE.join(" or ") },
    ],
    options: {
      issue: ISSUE_OPTION,
      reason: {
        type: "string",
        placeholder: "why",
        description: "Posted on the task as a comment",
      },
      ...CAPTAIN_JSON_OPTIONS,
    },
    run: ({ positionals, options }, ctx) =>
      runCaptainCommand(
        deps,
        "captain task status",
        ctx,
        { ...options, action: "set a task's status" },
        async ({ captain }) => {
          const status = positionals.status.trim().toLowerCase();
          const blockers = (SETTABLE as readonly string[]).includes(status)
            ? []
            : [
                {
                  reason: `${JSON.stringify(positionals.status)} is not a status this sets`,
                  fix: `pass ${SETTABLE.join(" or ")}`,
                },
              ];
          const resolved = await tasksOrRefuse(() =>
            resolveTask(deps, captain, positionals.task, options.issue),
          );
          if ("blocker" in resolved) blockers.push(resolved.blocker);
          if (blockers.length > 0 || !("task" in resolved)) throw new Refusal(blockers);
          const { task } = resolved;
          const updated = await tasksOrRefuse(() =>
            tasksFor(deps.tasks, captain.threadId).updateTaskStatus({
              taskId: task.id,
              status: status as Settable,
              authorName: `${captain.name} Captain`,
            }),
          );
          const notes: string[] = [];
          const reason = options.reason?.trim() || null;
          if (reason !== null) {
            const label = status === "done" ? "Done" : "Canceled";
            const warning = await captainCommentOnce(
              deps,
              captain,
              task.id,
              `${label}: ${reason}`,
              { kind: status as Settable, reason },
            );
            if (warning !== null) notes.push(warning);
          }
          await recordOutcome(deps, captain.threadId, "task status", deps.now(), task.id);
          // A closed task has nothing left to ship.
          notes.push(...(await supersedeShipAsksOnClose(deps, captain, task, status)));
          deps.bb.rpc.experimental_invalidate([crewTag(captain.threadId)]);
          return render(
            [
              {
                id: task.key,
                ok: true,
                state: updated.status,
                data: { status: updated.status, was: task.status, reason },
              },
            ],
            options.json,
            notes,
          );
        },
      ),
  });
}
