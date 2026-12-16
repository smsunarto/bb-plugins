import {
  ISSUE_OPTION,
  batchTargets,
  CAPTAIN_JSON_OPTIONS,
  runCaptainCommand,
  type CommandDeps,
} from "./deps.ts";
import { projectId } from "../native-bindings.ts";
import { repoKey } from "../store/captains.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { crewTag } from "../../contract/rpc.ts";
import { readCallerFile } from "../caller.ts";
import { resolveTask, tasksBlocker, tasksOrRefuse } from "../crew.ts";
import { refuse, Refusal, render, type Blocker, type Item, refuseWith } from "../output.ts";
import { delegateTask, tasksFor, TasksError } from "../tasks-client.ts";

/** Statuses a new task may start in; dispatch moves it on from either. */
const START_STATUSES = ["backlog", "todo"] as const;
/** Tasks' priorities, as `bb tasks create` takes them, most urgent first. */
export const PRIORITIES = ["urgent", "high", "medium", "low", "none"] as const;

/** A task title on one line of text output, so it cannot add lines shaped like result rows. */
export function oneLine(text: string): string {
  // oxlint-disable-next-line no-control-regex -- control characters are what this strips
  return text.replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
}

function validateCreateProject(
  deps: CommandDeps,
  captain: { threadId: string; repos: readonly import("../store.ts").Repo[] },
  address: string,
  blockers: Blocker[],
): { id: string } | null {
  const prefix = address.toUpperCase();
  if (deps.native) {
    const matches = captain.repos.filter(
      (r) =>
        r.bbProjectId === address ||
        repoKey(r) === address ||
        (!r.linearTeamId && r.tasksProjectKey === address),
    );
    const [repo] = matches;
    if (repo && !repo.linearTeamId)
      refuseWith(
        `${repo.bbProjectId} is unbound`,
        `bb captain repo bind ${repo.bbProjectId} --team <KEY-or-UUID> --captain ${captain.threadId}`,
      );
    if (matches.length !== 1 || !repo)
      refuseWith(`unknown or ambiguous repo ${address}`, "bb captain repo list");
    return { id: projectId({ captainId: captain.threadId, repo }) };
  }
  const keys = captain.repos.map(repoKey);
  if (!keys.includes(prefix)) {
    blockers.push({
      reason: `${prefix} is not in this Captain's repos (${keys.join(", ")})`,
      fix: `bb captain repo add <project> --tasks ${prefix}`,
    });
  }
  return null;
}

/**
 * `bb captain create`: create a task in one of the Captain's repos and record
 * the Captain as its owner, so the Overview lists it before any crew is
 * dispatched. Tasks records no creator, so a task made with raw
 * `bb tasks create` belongs to no Captain until one dispatches or claims it.
 */
export function createCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Create a task owned by this Captain; prints the new key",
    unexpectedPositionalHint: "the task title belongs in --title <title>.",
    options: {
      project: {
        type: "string",
        required: true,
        placeholder: "KEY",
        description: "Team key or bb project ID from bb captain repo list (legacy: project key)",
      },
      title: { type: "string", required: true, description: "Task title" },
      "description-file": {
        type: "string",
        placeholder: "path",
        description: "Read the description, the brief, from this UTF-8 file on the calling machine",
      },
      description: {
        type: "string",
        placeholder: "markdown",
        description: "The description inline; use --description-file for a brief",
      },
      priority: { type: "enum", values: PRIORITIES, default: "none", description: "Task priority" },
      status: {
        type: "enum",
        values: START_STATUSES,
        default: "backlog",
        description: "The status it starts in",
      },
      ...CAPTAIN_JSON_OPTIONS,
    },
    constraints: [{ kind: "at-most-one", options: ["description", "description-file"] }],
    run: ({ options }, ctx) =>
      runCaptainCommand(
        deps,
        "captain create",
        ctx,
        { ...options, action: "create tasks" },
        async ({ captain }) => {
          const title = options.title.trim();
          const address = options.project.trim();
          const prefix = address.toUpperCase();
          const blockers: Blocker[] =
            title === "" ? [{ reason: "the title is empty", fix: 'pass --title "<title>"' }] : [];
          const nativeProject = validateCreateProject(deps, captain, address, blockers);
          if (blockers.length > 0) return refuse("captain create", blockers, options.json);
          // Read --description-file before calling Tasks so missing-file errors surface ahead of Tasks lookups.
          const description =
            options["description-file"] === undefined
              ? (options.description ?? "")
              : await readCallerFile(deps.bb, ctx, options["description-file"]);
          const project =
            nativeProject ??
            (await tasksOrRefuse(() => deps.tasks.listProjects())).find(
              (entry) => entry.prefix.toUpperCase() === prefix,
            );
          if (!project)
            return refuse(
              "captain create",
              [
                {
                  reason: `Tasks has no project ${prefix}`,
                  fix: `bb captain repo add <project> --tasks ${prefix}`,
                },
              ],
              options.json,
            );
          // Create the task. A deadline that fires may still have created it, so that
          // refusal says to look for it before a rerun makes a second one.
          let task;
          try {
            task = await deps.tasks.createTask({
              projectId: project.id,
              title,
              description,
              status: options.status,
              priority: options.priority,
            });
          } catch (error) {
            if (!(error instanceof TasksError)) throw error;
            // A deadline that fires may still have created it, so say to look for it before rerunning.
            if (deps.store.native || !error.timedOut) throw new Refusal([tasksBlocker(error)]);
            refuseWith(
              `${error.message}; Tasks may still have created the task`,
              `look for it first with bb tasks list --search ${JSON.stringify(title)}; if it is there, bb captain claim <key> instead of rerunning`,
            );
          }
          if (!deps.store.native)
            deps.store.recordTaskOwner({
              captainId: captain.threadId,
              taskId: task.id,
              taskKey: task.key,
              source: "created",
              at: deps.now(),
            });
          deps.bb.rpc.experimental_invalidate([crewTag(captain.threadId)]);
          return render(
            [
              {
                id: task.key,
                ok: true,
                state: "created",
                detail: oneLine(task.title),
                data: { taskId: task.id, status: task.status, captain: captain.threadId },
              },
            ],
            options.json,
          );
        },
      ),
  });
}

const TASK_POSITIONAL = {
  name: "task",
  required: false,
  variadic: true,
  description: "Task keys, such as PLUG-14; case-insensitive",
} as const;

function ownershipCommand(deps: CommandDeps, kind: "claim" | "release") {
  const claim = kind === "claim";
  const delegate = claim ? "app" : null;
  return cliCommand({
    summary: claim
      ? "Make existing tasks this Captain's, so its Overview lists them"
      : "Drop tasks from this Captain's ownership, so its Overview stops listing them",
    positionals: [TASK_POSITIONAL],
    options: { ...CAPTAIN_JSON_OPTIONS, issue: ISSUE_OPTION },
    run: ({ positionals, options }, ctx) =>
      runCaptainCommand(
        deps,
        `captain ${kind}`,
        ctx,
        { ...options, action: `${kind} tasks` },
        async ({ captain }) => {
          const keys = [
            ...new Set(
              batchTargets(positionals.task, options.issue).map((k) => k.trim().toUpperCase()),
            ),
          ];
          const resolved = await tasksOrRefuse(() =>
            Promise.all(keys.map((key) => resolveTask(deps, captain, key, options.issue, true))),
          );
          const blockers = resolved.flatMap((e) => ("blocker" in e ? [e.blocker] : []));
          if (blockers.length > 0) throw new Refusal(blockers);
          const tasks = tasksFor(deps.tasks, captain.threadId);
          const items: Item[] = [];
          const notes: string[] = [];
          for (const entry of resolved) {
            if (!("task" in entry)) continue;
            const { task } = entry;
            const state = claim
              ? (deps.store.recordTaskOwner({
                  captainId: captain.threadId,
                  taskId: task.id,
                  taskKey: task.key,
                  source: "claimed",
                  at: deps.now(),
                }),
                "claimed")
              : deps.store.releaseTaskOwner(captain.threadId, task.id)
                ? "released"
                : "not owned";
            if (claim || (state === "released" && !deps.store.hasLiveTaskOwner(task.id))) {
              const note = await delegateTask(tasks, task, delegate);
              if (note) notes.push(note);
            }
            items.push({ id: task.key, ok: true, state, detail: oneLine(task.title) });
          }
          deps.bb.rpc.experimental_invalidate([crewTag(captain.threadId)]);
          return render(items, options.json, notes);
        },
      ),
  });
}

export const claimCommand = (deps: CommandDeps) => ownershipCommand(deps, "claim");
export const releaseCommand = (deps: CommandDeps) => ownershipCommand(deps, "release");
