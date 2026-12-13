import { repoKey } from "../store/captains.ts";
import { cliCommand, type PluginCliContext, type PluginCliResult } from "@get-bb/plugin-sdk";
import { withCaptainLock } from "../deadline.ts";
import { removeFolder, syncCaptainFolders, type ProjectWithSources } from "../captain-project.ts";
import { tasksOrRefuse } from "../crew.ts";
import { Refusal, render, refuseWith } from "../output.ts";
import { applyLink, isBlocker, planTasksLink, resolveBbProject } from "../repos.ts";
import type { Captain } from "../registry.ts";
import type { Repo } from "../store.ts";
import { CAPTAIN_JSON_OPTIONS, runCaptainCommand, type CommandDeps } from "./deps.ts";

const PROJECT = {
  name: "project",
  required: true,
  description: "A bb project id or name",
} as const;

/**
 * Run a repo write inside the Captain's repo lock against the live Captain
 * record: a write that waited for the lock acts on the repo list the one
 * before it left, never on a stale copy.
 */
function runLockedRepo(
  deps: CommandDeps,
  command: string,
  ctx: PluginCliContext,
  options: { captain?: string; json: boolean },
  run: (captain: Captain) => Promise<PluginCliResult>,
) {
  return runCaptainCommand(deps, command, ctx, options, ({ captain: acting }) =>
    withCaptainLock(acting.threadId, () => {
      const captain = deps.registry.get(acting.threadId);
      if (captain === null) {
        refuseWith(`${acting.name} is no longer a live Captain`, "bb captain status --all");
      }
      return run(captain);
    }),
  );
}

export const bindingOptions = {
  team: { type: "string", description: "Linear team key or UUID (native mode)" },
  unbound: { type: "boolean", description: "Add without a Linear team (native mode)" },
} as const;
export function repoListCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "List this Captain’s repositories and bindings",
    options: CAPTAIN_JSON_OPTIONS,
    run(input, ctx) {
      return runCaptainCommand(deps, "captain repo list", ctx, input.options, async ({ captain }) =>
        render(
          captain.repos.map((repo) => repoItem(repo, repoKey(repo) ? "bound" : "unbound", null)),
          input.options.json,
        ),
      );
    },
  });
}
export function repoBindCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Bind a registered bb project to a Linear team",
    positionals: [PROJECT],
    options: { ...CAPTAIN_JSON_OPTIONS, team: { ...bindingOptions.team, required: true } },
    run(input, ctx) {
      return runLockedRepo(deps, "captain repo bind", ctx, input.options, async (captain) => {
        const native = deps.native;
        if (!native) refuseWith("Binding requires native mode", "bb captain repo list");
        const address = input.positionals.project.trim();
        let current = captain.repos.find((r) => r.bbProjectId === address);
        if (!current) {
          const resolved = resolveBbProject(address, await deps.bb.sdk.projects.list());
          if ("blocker" in resolved) throw new Refusal([resolved.blocker]);
          current = captain.repos.find((r) => r.bbProjectId === resolved.project.id);
        }
        if (!current) refuseWith("Unknown bb project ID", "bb captain repo list");
        const id = current.bbProjectId;
        const repo = await tasksOrRefuse(() => native.plan(id, input.options, captain.repos));
        const bound = { ...repo, tasksProjectKey: current.tasksProjectKey };
        deps.store.putRepo(captain.threadId, bound);
        deps.registry.setRepos(
          captain.threadId,
          captain.repos.map((r) => (r === current ? bound : r)),
        );
        return render([repoItem(bound, "bound", null)], input.options.json);
      });
    },
  });
}
export function repoAddCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Add a repo to the Captain, linking or creating its Tasks project",
    positionals: [PROJECT],
    options: {
      ...bindingOptions,
      tasks: {
        type: "string",
        placeholder: "KEY",
        description:
          "The Tasks project key to link; an unlinked one is linked, a missing one is created (default: the linked one, else a new one)",
      },
      ...CAPTAIN_JSON_OPTIONS,
    },
    run(input, ctx) {
      const json = input.options.json;
      return runLockedRepo(deps, "captain repo add", ctx, input.options, async (captain) => {
        const projects = await deps.bb.sdk.projects.list();
        const resolved = resolveBbProject(input.positionals.project, projects);
        if ("blocker" in resolved) throw new Refusal([resolved.blocker]);
        const { project } = resolved;
        const key = input.options.tasks?.trim().toUpperCase();
        const current = captain.repos.find((repo) => repo.bbProjectId === project.id);
        if (deps.native) {
          const native = deps.native;
          if (key !== undefined)
            refuseWith("--tasks requires legacy mode", "use --team or --unbound");
          if (current && (input.options.team !== undefined || input.options.unbound))
            refuseWith(
              "repo already registered",
              "bb captain repo bind " + project.id + " --team <uuid>",
            );
          const repo =
            current ??
            (await tasksOrRefuse(() => native.plan(project.id, input.options, captain.repos)));
          if (!current) {
            deps.store.putRepo(captain.threadId, repo);
            deps.registry.setRepos(captain.threadId, [...captain.repos, repo]);
          }
          return render(
            [repoItem(repo, current ? "exists" : "added", project.name)],
            json,
            await folderNotes(deps, captain, [repo], projects),
          );
        }
        if (input.options.team !== undefined || input.options.unbound)
          refuseWith("native options require v2", "use --tasks");
        if (current !== undefined && (key === undefined || key === repoKey(current))) {
          // Linked already, but an earlier add may have left its folder off: add it now.
          const notes = await folderNotes(deps, captain, [current], projects);
          return render([repoItem(current, "exists", project.name)], json, notes);
        }
        const tasksProjects = await tasksOrRefuse(() => deps.tasks.listProjects());
        const plan = planTasksLink(
          project,
          tasksProjects,
          key,
          new Set(tasksProjects.map((entry) => entry.prefix)),
        );
        if (isBlocker(plan)) throw new Refusal([plan]);
        const { repo, note } = await tasksOrRefuse(() => applyLink(deps.tasks, project, plan));
        deps.store.putRepo(captain.threadId, repo);
        deps.registry.setRepos(captain.threadId, [
          ...captain.repos.filter((entry) => entry.bbProjectId !== project.id),
          repo,
        ]);
        const notes = [
          ...(note === null ? [] : [note]),
          ...(await folderNotes(deps, captain, [repo], projects)),
        ];
        return render([repoItem(repo, "added", project.name)], json, notes);
      });
    },
  });
}

export function repoRemoveCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Remove a repo from the Captain; its tasks stay in Tasks",
    positionals: [{ ...PROJECT, description: "A bb project id or name, or its Tasks key" }],
    options: CAPTAIN_JSON_OPTIONS,
    run(input, ctx) {
      const json = input.options.json;
      return runLockedRepo(deps, "captain repo remove", ctx, input.options, async (captain) => {
        const address = input.positionals.project.trim();
        if (
          deps.native &&
          captain.repos.filter((r) => repoKey(r) === address.toUpperCase()).length > 1
        )
          refuseWith("ambiguous team key", "pass the bb project ID");
        let repo = captain.repos.find(
          (entry) => entry.bbProjectId === address || repoKey(entry) === address.toUpperCase(),
        );
        if (repo === undefined) {
          const resolved = resolveBbProject(address, await deps.bb.sdk.projects.list());
          if ("project" in resolved) {
            repo = captain.repos.find((entry) => entry.bbProjectId === resolved.project.id);
          }
        }
        if (repo === undefined) {
          return render(
            [{ id: address, ok: true, state: "absent", detail: "not one of this Captain's repos" }],
            json,
          );
        }
        if (!deps.native && captain.repos.length === 1) {
          refuseWith(
            `${repoKey(repo) ?? repo.bbProjectId} is this Captain's only repo`,
            "bb captain repo add <project> first, or bb captain archive",
          );
        }
        const rest = captain.repos.filter((entry) => entry.bbProjectId !== repo.bbProjectId);
        // The folder goes first, and the record only once bb confirms it: a
        // record dropped first would leave the checkout writable with nothing to retry.
        await removeRepoFolder(deps, captain, repo, rest);
        deps.store.removeRepo(captain.threadId, repo.bbProjectId);
        deps.registry.setRepos(captain.threadId, rest);
        return render([repoItem(repo, "removed", null)], json);
      });
    },
  });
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
    refuseWith(
      `${repoKey(removed) ?? removed.bbProjectId} is still a folder of the Captain's project: ${removal.warning ?? "not confirmed"}`,
      `rerun bb captain repo remove ${repoKey(removed) ?? removed.bbProjectId}`,
    );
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
      "no folder added: this Captain lives in the shared Captains project, which holds no Captain's folders; it stays there until bb can move a thread between projects",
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
    id: repo.linearTeamKey === undefined ? (repoKey(repo) ?? repo.bbProjectId) : repo.bbProjectId,
    ok: true,
    state,
    detail:
      repo.linearTeamKey !== undefined
        ? (repo.linearTeamKey ?? "unbound")
        : name === null
          ? repo.bbProjectId
          : `${repo.bbProjectId}  ${name}`,
    data: { ...repo },
  };
}
