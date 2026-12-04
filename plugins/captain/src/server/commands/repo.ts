import { cliCommand } from "@get-bb/plugin-sdk";
import { actingFor } from "../caller.ts";
import { refuseWhileMigrating, withCaptainLock } from "../fence.ts";
import { removeFolder, syncCaptainFolders, type ProjectWithSources } from "../captain-project.ts";
import { guard, Refusal, render } from "../output.ts";
import { applyLink, isBlocker, planTasksLink, resolveBbProject } from "../repos.ts";
import type { Captain } from "../registry.ts";
import type { Repo } from "../store.ts";
import { TrackerError } from "../tracker.ts";
import { CAPTAIN_OPTION, JSON_OPTION, type CommandDeps } from "./deps.ts";

const PROJECT = {
  name: "project",
  required: true,
  description: "A bb project id or name",
} as const;

export function repoAddCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Add a repo to the Captain, linking or creating its Tasks project",
    positionals: [PROJECT],
    options: {
      tasks: {
        type: "string",
        placeholder: "KEY",
        description:
          "The Tasks project key to link; an unlinked one is linked, a missing one is created (default: the linked one, else a new one)",
      },
      captain: CAPTAIN_OPTION,
      json: JSON_OPTION,
    },
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain repo add", json, async () => {
        const { captain: acting } = await actingFor(deps, ctx, {
          captain: input.options.captain,
        });
        return withCaptainLock(acting.threadId, async () => {
          const captain = freshCaptain(deps, acting);
          const projects = await deps.bb.sdk.projects.list();
          const resolved = resolveBbProject(input.positionals.project, projects);
          if ("blocker" in resolved) throw new Refusal([resolved.blocker]);
          const { project } = resolved;
          const key = input.options.tasks?.trim().toUpperCase();
          const current = captain.repos.find((repo) => repo.bbProjectId === project.id);
          if (current !== undefined && (key === undefined || key === current.tasksProjectKey)) {
            // Linked already, but an earlier add may have left its folder off: add it now.
            const notes = await folderNotes(deps, captain, [current], projects);
            return render([repoItem(current, "exists", project.name)], json, notes);
          }
          const tasksProjects = await tasksCall(() => deps.tracker.listProjects());
          const plan = planTasksLink(
            project,
            tasksProjects,
            key,
            new Set(tasksProjects.map((entry) => entry.prefix)),
          );
          if (isBlocker(plan)) throw new Refusal([plan]);
          const { repo, note } = await tasksCall(() => applyLink(deps.tracker, project, plan));
          deps.store.putRepo(captain.threadId, repo);
          deps.registry.setRepos(captain.threadId, [
            ...captain.repos.filter((entry) => entry.bbProjectId !== project.id),
            repo,
          ]);
          const notes = note === null ? [] : [note];
          notes.push(...(await folderNotes(deps, captain, [repo], projects)));
          return render([repoItem(repo, "added", project.name)], json, notes);
        });
      });
    },
  });
}

export function repoRemoveCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Remove a repo from the Captain; its tasks stay in Tasks",
    positionals: [{ ...PROJECT, description: "A bb project id or name, or its Tasks key" }],
    options: { captain: CAPTAIN_OPTION, json: JSON_OPTION },
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain repo remove", json, async () => {
        const { captain: acting } = await actingFor(deps, ctx, {
          captain: input.options.captain,
        });
        return withCaptainLock(acting.threadId, async () => {
          const captain = freshCaptain(deps, acting);
          const address = input.positionals.project.trim();
          let repo = captain.repos.find(
            (entry) =>
              entry.bbProjectId === address || entry.tasksProjectKey === address.toUpperCase(),
          );
          if (repo === undefined) {
            const resolved = resolveBbProject(address, await deps.bb.sdk.projects.list());
            if ("project" in resolved) {
              repo = captain.repos.find((entry) => entry.bbProjectId === resolved.project.id);
            }
          }
          if (repo === undefined) {
            return render(
              [
                {
                  id: address,
                  ok: true,
                  state: "absent",
                  detail: "not one of this Captain's repos",
                },
              ],
              json,
            );
          }
          if (captain.repos.length === 1) {
            throw new Refusal([
              {
                reason: `${repo.tasksProjectKey} is this Captain's only repo`,
                fix: "bb captain repo add <project> first, or bb captain archive",
              },
            ]);
          }
          const removed = repo;
          const rest = captain.repos.filter((entry) => entry.bbProjectId !== removed.bbProjectId);
          // The folder goes first, and the record only once bb confirms it: a
          // record dropped first would leave the checkout writable with nothing to retry.
          await removeRepoFolder(deps, captain, removed, rest);
          deps.store.removeRepo(captain.threadId, removed.bbProjectId);
          deps.registry.setRepos(captain.threadId, rest);
          return render([repoItem(removed, "removed", null)], json);
        });
      });
    },
  });
}

/**
 * The Captain as it is now, inside its repo lock: a write that waited for the
 * lock acts on the repo list the one before it left, never on a stale copy.
 */
function freshCaptain(deps: CommandDeps, acting: Captain): Captain {
  refuseWhileMigrating(deps.store, acting.threadId, "changing repos", "setup");
  const captain = deps.registry.get(acting.threadId);
  if (captain === null) {
    throw new Refusal([
      { reason: `${acting.name} is no longer a live Captain`, fix: "bb captain status --all" },
    ]);
  }
  return captain;
}

/**
 * Take a removed repo's folder off the Captain's project. Refuses, keeping the
 * repo and its record, when bb does not confirm the removal. Another repo of
 * this Captain with the same path keeps the folder.
 */
async function removeRepoFolder(
  deps: CommandDeps,
  captain: Captain,
  removed: Repo,
  rest: readonly Repo[],
): Promise<void> {
  const folder = deps.store.repoFolder(captain.threadId, removed.bbProjectId);
  if (captain.ownProject !== true || folder === null) return;
  const shared = rest.some(
    (entry) => deps.store.repoFolder(captain.threadId, entry.bbProjectId)?.path === folder.path,
  );
  if (shared) return;
  const { primaryHostId } = await deps.bb.sdk.system.config();
  const removal = await removeFolder(deps, captain.homeProjectId, primaryHostId ?? "", folder);
  if (!removal.removed) {
    throw new Refusal([
      {
        reason: `${removed.tasksProjectKey} is still a folder of the Captain's project: ${removal.warning ?? "not confirmed"}`,
        fix: `rerun bb captain repo remove ${removed.tasksProjectKey}`,
      },
    ]);
  }
}

/** Add a repo's folder to the Captain's own project; a shared-project Captain gets a note instead. */
async function folderNotes(
  deps: CommandDeps,
  captain: Captain,
  repos: Repo[],
  projects: readonly ProjectWithSources[],
): Promise<string[]> {
  if (captain.ownProject !== true) {
    return [
      "no folder added: this Captain lives in the shared Captains project; bb captain migrate moves it to its own",
    ];
  }
  const { primaryHostId } = await deps.bb.sdk.system.config();
  if (primaryHostId === null)
    return ["warning: no folder added: the bb server has no local machine"];
  const warnings = await syncCaptainFolders(
    deps,
    { ...captain, repos },
    { hostId: primaryHostId, drive: false, projects },
  );
  return warnings.map((warning) => `warning: ${warning}`);
}

function repoItem(repo: Repo, state: string, name: string | null) {
  return {
    id: repo.tasksProjectKey,
    ok: true,
    state,
    detail: name === null ? repo.bbProjectId : `${repo.bbProjectId}  ${name}`,
    data: { bbProjectId: repo.bbProjectId, tasksProjectKey: repo.tasksProjectKey },
  };
}

async function tasksCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof TrackerError)) throw error;
    throw new Refusal([
      { reason: error.message, fix: "bb plugin list; enable it with bb plugin enable scott-tasks" },
    ]);
  }
}
