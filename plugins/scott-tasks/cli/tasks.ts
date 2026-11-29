import { cliCommand, type PluginCliResult } from "@get-bb/plugin-sdk";
import { createComment, type PostedComment } from "../api";
import { publishAttachmentChanged, saveAttachmentFromBytes } from "../attachments";
import type { ParentNotification } from "../db";
import {
  TASK_PRIORITIES,
  TASK_STATUSES,
  type Attachment,
  type DisplayComment,
  type Label,
  type Project,
  type Task,
} from "../shared/contract";
import { errorMessage } from "../shared/errors";
import { TASK_SORTS, TASKS_PAGE_DEFAULT_LIMIT, TASKS_PAGE_MAX_LIMIT } from "../shared/pagination";
import { bytes, detail, table } from "./format";
import {
  CliError,
  JSON_OPTION,
  KEY_POSITIONAL,
  MACHINE_OPTION,
  PROJECT_OPTION,
  REQUIRED_PROJECT_OPTION,
  attachmentFileName,
  guard,
  listAllTasks,
  listProjects,
  listTaskAttachments,
  projectLabels,
  readAttachedAndTextFiles,
  readTextFile,
  requiredProject,
  resolveClientMachine,
  resolveLabel,
  resolveProject,
  resolveTask,
  selectedProject,
  taskAuthor,
  unwrapTask,
  type CliDeps,
  type TasksDomain,
} from "./shared";

function parentNotificationLine(notification: ParentNotification): string {
  switch (notification.state) {
    case "delivered":
      return `Woke parent ${notification.targetThreadId}`;
    case "pending":
      return `Parent wake pending${notification.lastError ? ` (${notification.lastError})` : ""}; Tasks retries it`;
    case "undeliverable":
      return `Parent wake undeliverable: ${notification.reason}`;
  }
}

/** A comment's result lines; a failed attachment or an undeliverable wake exits 1 with the comment saved. */
function commentResult(
  task: Task,
  posted: PostedComment,
  options: { json: boolean; attachPaths: readonly string[] },
): PluginCliResult {
  const { comment, attachments, parentNotification } = posted;
  const failed = posted.failedAttachments.map((entry) => ({
    path: options.attachPaths[entry.index] ?? entry.fileName,
    error: entry.error,
  }));
  const undeliverable = parentNotification?.state === "undeliverable";
  const stdout = options.json
    ? JSON.stringify({
        comment,
        ...(options.attachPaths.length > 0 ? { attachments, failedAttachments: failed } : {}),
        ...(parentNotification === null ? {} : { parentNotification }),
      })
    : [
        `Commented on ${task.key}  ${comment.id}`,
        ...attachments.map((attachment) => `Attached ${attachment.fileName}  ${attachment.id}`),
        ...failed.map((entry) => `Failed to attach ${entry.path}: ${entry.error}`),
        ...failed.map(
          (entry) => `Retry with: bb tasks attachment add ${comment.id} --file ${entry.path}`,
        ),
        ...(parentNotification === null ? [] : [parentNotificationLine(parentNotification)]),
      ].join("\n");
  if (failed.length === 0 && !undeliverable) return { exitCode: 0, stdout };
  const problems = [
    ...(failed.length === 0 ? [] : [`${failed.length} attachment(s) failed`]),
    ...(undeliverable ? ["the parent wake is undeliverable"] : []),
  ];
  return {
    exitCode: 1,
    stdout,
    stderr: `commented on ${task.key} as ${comment.id}, but ${problems.join(" and ")}; do not re-post the comment`,
  };
}

// An agent comment shows as its thread; only it has a provider column.
function commentAuthorColumns(comment: DisplayComment): [author: string, provider: string] {
  if (comment.source.kind !== "agent") return [comment.authorName, "-"];
  return [comment.source.threadTitle ?? comment.authorName, comment.source.provider?.name ?? "-"];
}

async function labelsForTaskList(
  domain: TasksDomain,
  projects: readonly Project[],
): Promise<Map<string, Label>> {
  const labels = new Map<string, Label>();
  for (const project of projects) {
    for (const label of await projectLabels(domain, project.id)) {
      labels.set(label.id, label);
    }
  }
  return labels;
}

function resolveListLabelIds(
  labelById: ReadonlyMap<string, Label>,
  names: readonly string[],
  projectScoped: boolean,
): string[] {
  return names.map((name) => {
    const matches = [...labelById.values()].filter(
      (label) => label.name.toLowerCase() === name.trim().toLowerCase(),
    );
    if (matches.length === 0) {
      throw new CliError(`label not found: ${name}`, { code: "label_not_found" });
    }
    if (matches.length > 1 && !projectScoped) {
      throw new CliError(`label name exists in multiple projects; pass --project: ${name}`, {
        code: "label_ambiguous",
      });
    }
    return matches[0]!.id;
  });
}

function applyLabelEdits(
  currentLabelIds: readonly string[],
  labels: readonly Label[],
  addNames: readonly string[],
  removeNames: readonly string[],
): string[] | undefined {
  if (addNames.length === 0 && removeNames.length === 0) return undefined;
  const nextLabels = new Set(currentLabelIds);
  for (const name of addNames) nextLabels.add(resolveLabel(labels, name).id);
  for (const name of removeNames) nextLabels.delete(resolveLabel(labels, name).id);
  return [...nextLabels];
}

export function taskCommands({ bb, store, domain }: CliDeps) {
  return {
    create: cliCommand({
      summary: "Create a task",
      unexpectedPositionalHint: "the task title belongs in --title <title>.",
      options: {
        project: PROJECT_OPTION,
        title: {
          type: "string",
          required: true,
          aliases: ["name", "subject"],
          description: "Task title",
        },
        description: {
          type: "string",
          placeholder: "markdown",
          aliases: ["body", "details", "text", "content"],
          description: "Markdown description; use --description-file for long text",
        },
        "description-file": {
          type: "string",
          placeholder: "path",
          description: "Read the description from this UTF-8 file on the invoking machine",
        },
        priority: {
          type: "enum",
          values: TASK_PRIORITIES,
          default: "none",
          description: "Task priority",
        },
        label: {
          type: "string",
          repeatable: true,
          split: ",",
          placeholder: "name",
          aliases: ["labels"],
          description: "Existing label name; repeat the flag or pass a comma-separated list",
        },
        due: {
          type: "string",
          placeholder: "YYYY-MM-DD",
          aliases: ["due-date"],
          description: "Due date as a calendar date, YYYY-MM-DD",
        },
        parent: {
          type: "string",
          placeholder: "key-or-id",
          description: "Parent task key or id; tasks support at most one level of sub-tasks",
        },
        attach: {
          type: "string",
          repeatable: true,
          placeholder: "path",
          aliases: ["file", "attachment"],
          description:
            "File to attach, repeatable; read from the invoking machine, at most 25 MB each",
        },
        machine: MACHINE_OPTION,
        json: JSON_OPTION,
      },
      constraints: [
        {
          kind: "at-most-one",
          options: ["description", "description-file"],
        },
      ],
      run(input, ctx) {
        return guard(async () => {
          const { attachSources, text: description } = await readAttachedAndTextFiles(
            bb,
            domain,
            ctx,
            {
              attach: input.options.attach,
              textFile: input.options["description-file"],
              textFileFlag: "--description-file",
              fallbackText: input.options.description,
              machine: input.options.machine,
            },
          );
          const project = await selectedProject(domain, ctx, input.options.project, true);
          if (!project) throw new CliError("project is required");
          const labels = await projectLabels(domain, project.id);
          const labelIds = input.options.label.map((name) => resolveLabel(labels, name).id);
          const parentAddress = input.options.parent;
          const parent = parentAddress ? await resolveTask(domain, parentAddress) : undefined;
          const task = unwrapTask(
            await domain.createTask({
              projectId: project.id,
              title: input.options.title,
              description: description ?? "",
              status: "backlog",
              priority: input.options.priority,
              dueDate: input.options.due ?? null,
              parentTaskId: parent?.id ?? null,
              labelIds,
            }),
          );
          const attachments: Attachment[] = [];
          const failedAttachments: Array<{ path: string; error: string }> = [];
          for (const source of attachSources) {
            try {
              const attachment = await saveAttachmentFromBytes(store.tasks, source.bytes, {
                owner: { kind: "task", taskId: task.id },
                fileName: attachmentFileName(source.path),
              });
              publishAttachmentChanged(bb, store.tasks, attachment);
              attachments.push(attachment);
            } catch (error) {
              failedAttachments.push({
                path: source.path,
                error: errorMessage(error),
              });
            }
          }
          const stdout = input.options.json
            ? JSON.stringify({ task, attachments, failedAttachments })
            : [
                `Created ${task.key}  ${task.title}`,
                ...attachments.map(
                  (attachment) => `Attached ${attachment.fileName}  ${attachment.id}`,
                ),
                ...failedAttachments.map(
                  (entry) => `Failed to attach ${entry.path}: ${entry.error}`,
                ),
                ...failedAttachments.map(
                  (entry) => `Retry with: bb tasks attachment add ${task.key} --file ${entry.path}`,
                ),
              ].join("\n");
          if (failedAttachments.length === 0) return stdout;
          return {
            exitCode: 1,
            stdout,
            stderr: `created ${task.key}, but ${failedAttachments.length} of ${attachSources.length} attachments failed; see stdout for per-file recovery commands`,
          };
        });
      },
    }),

    list: cliCommand({
      summary: "List and filter tasks",
      options: {
        project: PROJECT_OPTION,
        status: {
          type: "enum",
          values: TASK_STATUSES,
          repeatable: true,
          split: ",",
          aliases: ["statuses", "state"],
          description:
            "Keep only these workflow statuses; repeat the flag or pass a comma-separated list",
        },
        priority: {
          type: "enum",
          values: TASK_PRIORITIES,
          repeatable: true,
          split: ",",
          aliases: ["priorities"],
          description: "Keep only these priorities; repeat the flag or pass a comma-separated list",
        },
        label: {
          type: "string",
          repeatable: true,
          split: ",",
          placeholder: "name",
          aliases: ["labels"],
          description: "Keep only tasks carrying these label names; repeat or comma-separate",
        },
        active: {
          type: "boolean",
          description: "Keep only tasks with a live agent thread",
        },
        search: {
          type: "string",
          placeholder: "query",
          aliases: ["query", "q"],
          description: "Match title and description text",
        },
        sort: {
          type: "enum",
          values: TASK_SORTS,
          default: "manual",
          description: "Row order",
        },
        limit: {
          type: "integer",
          min: 1,
          max: TASKS_PAGE_MAX_LIMIT,
          default: TASKS_PAGE_DEFAULT_LIMIT,
          description: "Rows per page",
        },
        cursor: {
          type: "string",
          placeholder: "opaque",
          description: "Continue from a previous page's nextCursor with identical filters",
        },
        json: JSON_OPTION,
      },
      run(input, ctx) {
        return guard(async () => {
          const project = await selectedProject(domain, ctx, input.options.project, false);
          const projects = project ? [project] : await listProjects(domain);
          const labelById = await labelsForTaskList(domain, projects);
          const labelIds = resolveListLabelIds(
            labelById,
            input.options.label,
            project !== undefined,
          );
          const limit = input.options.limit;
          const result = await domain.listTasks({
            projectId: project?.id,
            statuses: input.options.status.length > 0 ? input.options.status : undefined,
            priorities: input.options.priority.length > 0 ? input.options.priority : undefined,
            labelIds: labelIds.length > 0 ? labelIds : undefined,
            activeOnly: input.options.active,
            search: input.options.search,
            sort: input.options.sort,
            limit,
            cursor: input.options.cursor,
          });
          const activeCounts = new Map<string, number>();
          for (const thread of (await domain.listActiveTaskThreads(null)).taskThreads) {
            activeCounts.set(thread.taskId, (activeCounts.get(thread.taskId) ?? 0) + 1);
          }
          const tasks = result.tasks.map((task) => ({
            ...task,
            labels: task.labelIds.map((id) => labelById.get(id)?.name ?? id),
            agentsWorking: activeCounts.get(task.id) ?? 0,
          }));
          if (input.options.json) {
            return JSON.stringify({
              tasks,
              nextCursor: result.nextCursor,
              limit,
            });
          }
          const output = table(
            ["KEY", "STATUS", "PRIORITY", "DUE", "TITLE", "LABELS", "AGENTS"],
            tasks.map((task) => [
              task.key,
              task.status,
              task.priority,
              task.dueDate ?? "-",
              task.title,
              task.labels.join(", ") || "-",
              task.agentsWorking,
            ]),
            "No tasks.",
          );
          return result.nextCursor === null
            ? output
            : `${output}\n\nMore results are available. Re-run with the same filters and add: --limit ${limit} --cursor ${result.nextCursor}`;
        });
      },
    }),

    show: cliCommand({
      summary: "Show full task details",
      aliases: ["get"],
      suggestFor: ["view", "read", "info", "detail", "details", "describe"],
      positionals: [KEY_POSITIONAL],
      options: { json: JSON_OPTION },
      run(input) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const project = await resolveProject(domain, task.projectId);
          const allLabels = await projectLabels(domain, project.id);
          const labelById = new Map(allLabels.map((label) => [label.id, label]));
          const labels = task.labelIds.map((id) => labelById.get(id)!).filter(Boolean);
          const subtasks = await listAllTasks(domain, { parentTaskId: task.id });
          const { comments } = await domain.listComments({ taskId: task.id });
          const attachments = await listTaskAttachments(domain, task.id, comments);
          const { taskThreads } = await domain.listTaskThreads({ taskId: task.id });
          const { pullRequests, unavailableThreadIds } = await domain.listTaskPullRequests({
            taskId: task.id,
          });
          if (input.options.json) {
            return JSON.stringify({
              task,
              project,
              labels,
              subtasks,
              // Comment files stay under their comment, so each appears once.
              attachments: attachments.filter((attachment) => attachment.owner.kind === "task"),
              taskThreads,
              pullRequests,
              pullRequestUnavailableThreadIds: unavailableThreadIds,
              comments,
            });
          }
          return [
            detail([
              ["Task", `${task.key} — ${task.title}`],
              ["ID", task.id],
              ["Project", `${project.prefix} — ${project.name}`],
              ["Status", task.status],
              ["Priority", task.priority],
              ["Due", task.dueDate ?? "-"],
              ["Parent", task.parentTaskId ?? "-"],
              ["Labels", labels.map((label) => label.name).join(", ") || "-"],
              ["Created", task.createdAt],
              ["Updated", task.updatedAt],
            ]),
            `Description\n${task.description || "(none)"}`,
            `Sub-tasks\n${table(
              ["KEY", "STATUS", "PRIORITY", "TITLE"],
              subtasks.map((subtask) => [
                subtask.key,
                subtask.status,
                subtask.priority,
                subtask.title,
              ]),
              "(none)",
            )}`,
            `Attachments\n${table(
              ["ID", "NAME", "SIZE"],
              attachments.map((attachment) => [
                attachment.id,
                attachment.fileName,
                bytes(attachment.sizeBytes),
              ]),
              "(none)",
            )}`,
            `Attached threads\n${table(
              ["THREAD", "STATUS", "PRESET", "TITLE"],
              taskThreads.map((thread) => [
                thread.threadId,
                thread.liveStatus,
                thread.presetName,
                thread.title,
              ]),
              "(none)",
            )}`,
            `Pull requests\n${table(
              ["PR", "STATE", "TITLE", "URL"],
              pullRequests.map((pullRequest) => [
                `#${pullRequest.number}`,
                pullRequest.state,
                pullRequest.title,
                pullRequest.url,
              ]),
              "(none)",
            )}${
              unavailableThreadIds.length > 0
                ? `\nPR lookup unavailable for: ${unavailableThreadIds.join(", ")}`
                : ""
            }`,
            `Comments\n${table(
              ["TIME", "KIND", "AUTHOR", "PROVIDER", "BODY"],
              comments.map((comment) => [
                comment.createdAt,
                comment.source.kind,
                ...commentAuthorColumns(comment),
                comment.body,
              ]),
              "(none)",
            )}`,
          ].join("\n\n");
        });
      },
    }),

    update: cliCommand({
      summary: "Update task fields and labels",
      positionals: [KEY_POSITIONAL],
      options: {
        status: {
          type: "enum",
          values: TASK_STATUSES,
          aliases: ["state"],
          description:
            "New workflow status; in_review when implementation needs review, done when the criteria are met",
        },
        priority: {
          type: "enum",
          values: TASK_PRIORITIES,
          description: "New priority",
        },
        title: {
          type: "string",
          aliases: ["name", "subject"],
          description: "New title",
        },
        description: {
          type: "string",
          placeholder: "markdown",
          aliases: ["body", "details", "text", "content"],
          description: "Replacement markdown description; use --description-file for long text",
        },
        "description-file": {
          type: "string",
          placeholder: "path",
          description:
            "Read the replacement description from this UTF-8 file on the invoking machine",
        },
        due: {
          type: "string",
          placeholder: "YYYY-MM-DD",
          aliases: ["due-date"],
          description: "New due date as a calendar date, YYYY-MM-DD",
        },
        "no-due": { type: "boolean", description: "Clear the due date" },
        parent: {
          type: "string",
          placeholder: "key-or-id",
          description: "New parent task key or id; tasks support at most one level of sub-tasks",
        },
        "no-parent": {
          type: "boolean",
          description: "Promote the task to the top level",
        },
        "add-label": {
          type: "string",
          repeatable: true,
          split: ",",
          placeholder: "name",
          description: "Existing label name to add; repeat or comma-separate",
        },
        "remove-label": {
          type: "string",
          repeatable: true,
          split: ",",
          placeholder: "name",
          description: "Label name to remove; repeat or comma-separate",
        },
        machine: MACHINE_OPTION,
        json: JSON_OPTION,
      },
      constraints: [
        { kind: "at-most-one", options: ["description", "description-file"] },
        { kind: "at-most-one", options: ["due", "no-due"] },
        { kind: "at-most-one", options: ["parent", "no-parent"] },
        { kind: "requires", option: "machine", needs: ["description-file"] },
      ],
      run(input, ctx) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const parentAddress = input.options.parent;
          const parent =
            parentAddress === undefined ? undefined : await resolveTask(domain, parentAddress);
          const descriptionFile = input.options["description-file"];
          const description =
            descriptionFile === undefined
              ? input.options.description
              : await readTextFile(
                  bb,
                  await resolveClientMachine(bb, domain, input.options.machine, ctx),
                  descriptionFile,
                );
          const labels = await projectLabels(domain, task.projectId);
          const labelIds = applyLabelEdits(
            task.labelIds,
            labels,
            input.options["add-label"],
            input.options["remove-label"],
          );
          const changes = {
            status: input.options.status,
            priority: input.options.priority,
            title: input.options.title,
            description,
            dueDate: input.options["no-due"] ? null : input.options.due,
            parentTaskId:
              parentAddress === undefined && !input.options["no-parent"]
                ? undefined
                : (parent?.id ?? null),
            labelIds,
          };
          if (Object.values(changes).every((value) => value === undefined)) {
            throw new CliError("no task changes were provided", { code: "no_changes" });
          }
          const updated = unwrapTask(
            await domain.updateTask({
              taskId: task.id,
              ...changes,
              authorName: taskAuthor(ctx),
            }),
          );
          return input.options.json
            ? JSON.stringify({ task: updated })
            : `Updated ${updated.key}  ${updated.title}`;
        });
      },
    }),

    move: cliCommand({
      summary: "Move a task and its sub-tasks to another project",
      description:
        "Moved tasks get new keys in the target project; their old keys keep resolving. Labels are matched by name in the target project and created there when missing. A sub-task moved on its own is detached from its parent.",
      positionals: [KEY_POSITIONAL],
      options: {
        project: REQUIRED_PROJECT_OPTION,
        json: JSON_OPTION,
      },
      run(input, ctx) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const project = await requiredProject(domain, ctx, input.options.project);
          const moved = unwrapTask(
            await domain.moveTaskToProject({
              taskId: task.id,
              projectId: project.id,
              authorName: taskAuthor(ctx),
            }),
          );
          if (input.options.json) {
            return JSON.stringify({ task: moved, previousKey: task.key });
          }
          return moved.key === task.key
            ? `${task.key} is already in ${project.prefix}`
            : `Moved ${task.key} to ${moved.key}  ${moved.title}`;
        });
      },
    }),

    comment: cliCommand({
      summary: "Add a markdown comment to a task",
      positionals: [KEY_POSITIONAL],
      options: {
        body: {
          type: "string",
          placeholder: "markdown",
          aliases: ["message", "text", "content"],
          stdin: true,
          description:
            "Comment markdown; --body-stdin reads one line, so use --body-file for long text",
        },
        "body-file": {
          type: "string",
          placeholder: "path",
          description: "Read the comment from this UTF-8 file on the invoking machine",
        },
        author: {
          type: "string",
          placeholder: "name",
          description: "Display name for the comment; defaults to the invoking thread or cli",
        },
        notify: {
          type: "boolean",
          description: "Deliver the comment to the thread that wrote the task's latest agent reply",
        },
        "notify-parent": {
          type: "boolean",
          description:
            "Wake this thread's parent with the comment's first line, its thread and its attachments; retried until delivered",
        },
        attach: {
          type: "string",
          repeatable: true,
          placeholder: "path",
          aliases: ["file", "attachment"],
          description:
            "File to attach to this comment, repeatable; read from the invoking machine, at most 25 MB each",
        },
        machine: MACHINE_OPTION,
        json: JSON_OPTION,
      },
      constraints: [{ kind: "exactly-one", options: ["body", "body-file"] }],
      run(input, ctx) {
        return guard(async () => {
          const task = await resolveTask(domain, input.positionals["key-or-id"]);
          const notifyParent = input.options["notify-parent"];
          if (notifyParent && !ctx.threadId) {
            throw new CliError("--notify-parent needs an invoking bb thread", {
              code: "missing_thread",
              hint: "run it from the agent thread whose parent should be woken",
            });
          }
          const { attachSources, text } = await readAttachedAndTextFiles(bb, domain, ctx, {
            attach: input.options.attach,
            textFile: input.options["body-file"],
            textFileFlag: "--body-file",
            fallbackText: input.options.body,
            machine: input.options.machine,
          });
          if (text === undefined) {
            throw new CliError("missing required --body or --body-file", {
              code: "missing_required",
            });
          }
          if (!text.trim()) {
            throw new CliError("comment body must not be blank");
          }
          const posted = await createComment(bb, store, {
            taskId: task.id,
            source: ctx.threadId ? { kind: "agent", threadId: ctx.threadId } : { kind: "user" },
            authorName: input.options.author ?? taskAuthor(ctx),
            body: text,
            notify: input.options.notify,
            awaitDelivery: true,
            attachments: attachSources.map((source) => ({
              fileName: attachmentFileName(source.path),
              bytes: source.bytes,
            })),
            notifyParent,
          });
          return commentResult(task, posted, {
            json: input.options.json,
            attachPaths: attachSources.map((source) => source.path),
          });
        });
      },
    }),
  };
}
