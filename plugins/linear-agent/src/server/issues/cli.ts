/**
 * `bb linear issue`: a team's Linear issues, their comments, files and linked
 * bb threads, from the command line. Each command prints one JSON value,
 * compact with `--json`; GenUI's Board reads the one `list` prints.
 */
import { cliCommand } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { status as statuses } from "../data-contract.ts";
import type { Cache } from "./cache.ts";
import { CliError, readTextFile, resolveMachineId, resolveThreadId } from "./client.ts";
import { files, JSON_OPTION, MACHINE_OPTION, target } from "./cli-files.ts";
import { input, runner, message, type Session } from "./cli-session.ts";
import { detachThread, recordWrite, task, priorities } from "./projection.ts";

const PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;
const text = (description: string) => ({ type: "string", description }) as const;
const json = { json: JSON_OPTION };
const project = text("Linear team key or UUID");
const priority = { type: "enum", values: PRIORITIES, description: "Linear priority" } as const;
const status = { type: "enum", values: statuses.options, description: "Workflow status" } as const;
const changes = {
  ...json,
  status,
  priority,
  title: text("Issue title"),
  description: text("Markdown description"),
  "description-file": text("Read description from client path"),
  machine: MACHINE_OPTION,
  due: text("YYYY-MM-DD"),
  parent: text("Parent TEAM-n or UUID"),
};
const description = { kind: "at-most-one", options: ["description", "description-file"] } as const;
type Options = {
  title?: string;
  description?: string;
  "description-file"?: string;
  machine?: string;
  priority?: string;
  status?: z.infer<typeof statuses>;
  due?: string;
  "no-due"?: boolean;
  parent?: string;
  "no-parent"?: boolean;
};
async function save(s: Session, o: Options, address?: string, name?: string) {
  const existing = address === undefined ? undefined : await s.issue(address);
  const { organizationId, teamId } = existing?.scope ?? (await s.project(name)).project;
  const scope = { organizationId, teamId };
  const map = await s.d.call("dataStateMap", scope);
  const fields = {
    title: o.title === undefined ? undefined : z.string().trim().min(1).parse(o.title),
    description:
      o["description-file"] !== undefined
        ? await readTextFile(s.d.bb, await s.machine(o.machine), o["description-file"])
        : o.description,
    priority: o.priority === undefined ? undefined : priorities.indexOf(o.priority),
    stateId: o.status ? map.destinations[o.status] : undefined,
    dueDate: o["no-due"] ? null : o.due === undefined ? undefined : z.iso.date().parse(o.due),
    parentId: o["no-parent"]
      ? null
      : o.parent === undefined
        ? undefined
        : (await s.issue(o.parent, scope)).taskId,
  };
  if (Object.values(fields).every((x) => x === undefined))
    throw new CliError("Provide an issue change");
  const row = existing
    ? await s.d.call("dataIssueUpdate", { ...scope, issueId: existing.taskId, fields })
    : await s.d.call("dataIssueCreate", { ...scope, id: crypto.randomUUID(), fields });
  const result = recordWrite(s.cache.bind(scope).b, row, map);
  return { task: { ...result.task, dueDate: row.dueDate } };
}
function matches(
  t: ReturnType<typeof task>,
  priorities: readonly string[] | undefined,
  search?: string,
) {
  if (priorities?.length && !priorities.includes(t.priority)) return false;
  return !search || [t.title, t.description, t.key].some((v) => v.toLowerCase().includes(search));
}
const continuation = text("Continue a previous page");
const resumeSchema = z.object({ after: z.string().optional(), id: z.uuid() });
function resume(cursor?: string) {
  if (!cursor?.startsWith("tasks.")) return { after: cursor, id: undefined };
  try {
    return resumeSchema.parse(JSON.parse(Buffer.from(cursor.slice(6), "base64url").toString()));
  } catch {
    throw new CliError("Invalid list cursor");
  }
}
// Linear exposes a page cursor only. If a local filter fills a result mid-page,
// replay that page through the last delivered UUID on the next invocation.
function remainder(after: string | undefined, id: string) {
  return "tasks." + Buffer.from(JSON.stringify({ after, id })).toString("base64url");
}
function remaining<T extends { id: string }>(nodes: T[], id?: string) {
  if (!id) return nodes;
  const start = nodes.findIndex((row) => row.id === id) + 1;
  if (!start) throw new CliError("Stale list cursor");
  return nodes.slice(start);
}
function nextPage(seen: Set<string | undefined>, cursor: string | null) {
  if (!cursor || seen.has(cursor)) throw new CliError("Missing or repeated Linear cursor");
  seen.add(cursor);
  return cursor;
}
/** The commands `bb linear` adds for issues (server/cli.ts), over the task API's cache. */
export function issueCommands(cache: Cache) {
  const { bb } = cache.host;
  const run = runner(cache);
  return {
    ...files(run),
    "issue team list": cliCommand({
      summary: "List Linear teams and project mapping",
      options: json,
      run: ({ options }, ctx) => run(ctx, options.json, (s) => s.projects()),
    }),
    "issue team show": cliCommand({
      summary: "Show a Linear team",
      options: json,
      positionals: [{ name: "team", description: "Team key or UUID", required: true }],
      run: ({ options, positionals }, ctx) =>
        run(ctx, options.json, (s) => s.project(positionals.team)),
    }),
    "issue create": cliCommand({
      summary: "Create an issue",
      options: { ...changes, title: { ...changes.title, required: true }, project },
      constraints: [description],
      run: ({ options: o }, ctx) => run(ctx, o.json, (s) => save(s, o, undefined, o.project)),
    }),
    "issue update": cliCommand({
      summary: "Edit an issue",
      options: {
        ...changes,
        "no-due": { type: "boolean", description: "Clear due date" },
        "no-parent": { type: "boolean", description: "Clear parent" },
      },
      constraints: [
        description,
        { kind: "at-most-one", options: ["due", "no-due"] },
        { kind: "at-most-one", options: ["parent", "no-parent"] },
      ],
      positionals: target,
      run: ({ options: o, positionals: p }, ctx) => run(ctx, o.json, (s) => save(s, o, p.target)),
    }),
    "issue list": cliCommand({
      summary: "List team issues",
      options: {
        ...json,
        project,
        status: { ...status, repeatable: true, split: "," },
        priority: { ...priority, repeatable: true, split: "," },
        search: text("Search title and description"),
        limit: { type: "integer", min: 1, max: 500, default: 100, description: "Maximum rows" },
        cursor: text("Continue a previous list"),
      },
      run: ({ options: o }, ctx) =>
        run(ctx, o.json, async (s) => {
          const { organizationId, teamId } = (await s.project(o.project)).project;
          const scope = { organizationId, teamId };
          const map = await s.d.call("dataStateMap", scope);
          const tasks: Array<ReturnType<typeof task> & { dueDate: string | null }> = [];
          let { after, id } = resume(o.cursor);
          const seen = new Set([after]);
          const search = o.search?.toLowerCase();
          const stateIds = o.status?.length
            ? map.states
                .filter((state) => o.status?.includes(state.status))
                .map((state) => state.id)
            : undefined;
          const single = o.priority?.length === 1 ? priorities.indexOf(o.priority[0]!) : undefined;
          const batch = !!search || (o.priority?.length ?? 0) > 1;
          // Spend at most five 100-row reads, even when no rows match.
          for (let n = 0; n < 5; n++) {
            const { nodes, pageInfo } = await s.d.call("dataIssues", {
              ...scope,
              stateIds,
              priority: single,
              after,
              first: batch ? 100 : Math.min(100, o.limit - tasks.length),
            });
            for (const row of remaining(nodes, id)) {
              const t = task(scope, row, map);
              if (matches(t, o.priority, search)) tasks.push({ ...t, dueDate: row.dueDate });
            }
            if (tasks.length > o.limit)
              return {
                tasks: tasks.slice(0, o.limit),
                nextCursor: remainder(after, tasks[o.limit - 1]!.id),
              };
            if (!pageInfo.hasNextPage) return { tasks, nextCursor: null };
            id = undefined;
            after = nextPage(seen, pageInfo.endCursor);
            if (tasks.length === o.limit) break;
          }
          return { tasks, nextCursor: after };
        }),
    }),
    "issue show": cliCommand({
      summary: "Show an issue and comments",
      options: { ...json, cursor: continuation },
      positionals: target,
      run: ({ options, positionals }, ctx) =>
        run(ctx, options.json, async (s) => {
          const { scope, row, taskId } = await s.issue(positionals.target);
          const map = await s.d.call("dataStateMap", scope);
          const comments = await s.operations(scope).listComments(
            input("listComments", {
              ...scope,
              taskId,
              consistency: "fresh",
              limit: 500,
              cursor: options.cursor,
            }),
          );
          return {
            task: { ...task(scope, row, map), dueDate: row.dueDate },
            comments: comments.items,
            nextCursor: comments.nextCursor,
          };
        }),
    }),
    "issue comment": cliCommand({
      summary: "Post a comment",
      options: {
        ...json,
        body: { ...text("Markdown body"), stdin: true },
        "body-file": text("Client file"),
        machine: MACHINE_OPTION,
      },
      constraints: [{ kind: "exactly-one", options: ["body", "body-file"] }],
      positionals: target,
      run: ({ options: o, positionals: p }, ctx) =>
        run(ctx, o.json, async (s) => {
          const { scope, taskId } = await s.issue(p.target);
          const body =
            o.body ?? (await readTextFile(bb, await s.machine(o.machine), o["body-file"]!));
          if (!body.trim()) throw new CliError("Blank comment");
          return s
            .operations(scope)
            .createComment(
              input("createComment", { ...scope, taskId, id: crypto.randomUUID(), body }),
            );
        }),
    }),
    ...Object.fromEntries(
      (
        [
          ["attachment list", "List an issue's files and links"],
          ["threads", "List the bb threads linked to an issue"],
          ["attach", "Link a bb thread to an issue"],
          ["detach", "Unlink a bb thread from an issue"],
        ] as const
      ).map(([name, summary]) => [
        `issue ${name}`,
        cliCommand({
          summary,
          options: {
            ...json,
            cursor: continuation,
            thread: text("Thread ID, defaults to invoking thread"),
          },
          positionals: target,
          run: ({ options: o, positionals: p }, ctx) =>
            run(ctx, o.json, async (s) => {
              const { scope, taskId } = await s.issue(p.target);
              if (name === "detach")
                return detachThread(s.cache, s.d, scope, taskId, resolveThreadId(o.thread, ctx));
              const api = s.operations(scope);
              const query = {
                ...scope,
                taskId,
                consistency: "fresh",
                limit: 500,
                cursor: o.cursor,
              };
              if (name === "attachment list") {
                const page = await api.listAttachments(input("listAttachments", query));
                return { attachments: page.items, nextCursor: page.nextCursor };
              }
              if (name === "attach")
                return api.taskThreadsAttach(
                  input("taskThreadsAttach", {
                    ...scope,
                    taskId,
                    threadId: resolveThreadId(o.thread, ctx),
                    presetName: null,
                  }),
                );
              const page = await api.listTaskThreads(input("listTaskThreads", query));
              return { taskThreads: page.items, nextCursor: page.nextCursor };
            }),
        }),
      ]),
    ),
    "issue dispatch": cliCommand({
      summary: "Launch a BB thread and link it",
      positionals: target,
      options: {
        ...json,
        project: text("BB project ID"),
        provider: text("Provider ID"),
        model: text("Model"),
        effort: { ...text("Reasoning level"), aliases: ["reasoning"] },
        permission: {
          type: "enum",
          values: ["accept-edits", "auto", "full"],
          description: "Permission mode",
        },
        tier: text("Service tier"),
        instructions: text("Extra instructions"),
        machine: MACHINE_OPTION,
        "base-branch": text("Worktree base"),
        "parent-thread": text("Parent thread ID"),
        "parent-notifications": {
          type: "enum",
          values: ["auto", "stuck", "off"],
          description: "Parent notifications",
        },
      },
      run: ({ options: o, positionals: p }, ctx) =>
        run(ctx, o.json, async (s) => {
          const projectId = o.project ?? ctx.projectId;
          if (!projectId || !s.cache.prefix)
            throw new CliError("Dispatch requires a BB project and HTTPS app URL");
          if (o["parent-notifications"] && !o["parent-thread"])
            throw new CliError("Specify --parent-thread");
          const { scope, taskId, row } = await s.issue(p.target);
          const base = o["base-branch"];
          if (base && !o.machine) throw new CliError("Specify --machine for --base-branch");
          const thread = await bb.sdk.threads.spawn({
            projectId,
            providerId: o.provider,
            model: o.model,
            reasoningLevel: o.effort,
            permissionMode: o.permission,
            serviceTier: o.tier,
            parentThreadId: o["parent-thread"],
            parentNotifications: o["parent-notifications"],
            environment: o.machine
              ? {
                  type: "host",
                  hostId: await resolveMachineId(bb, o.machine),
                  workspace: {
                    type: "managed-worktree",
                    baseBranch: base ? { kind: "named", name: base } : { kind: "default" },
                  },
                }
              : { type: "project-default" },
            title: row.identifier + " " + row.title,
            prompt: [row.identifier, row.title, row.description, o.instructions]
              .filter(Boolean)
              .join("\n\n"),
          });
          try {
            return await s.operations(scope).taskThreadsAttach(
              input("taskThreadsAttach", {
                ...scope,
                taskId,
                threadId: thread.id,
                presetName: null,
              }),
            );
          } catch (e) {
            throw new CliError(`Thread ${thread.id} started, attach failed: ${message(e)}`);
          }
        }),
    }),
  };
}
