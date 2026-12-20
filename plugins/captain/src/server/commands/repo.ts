import { isSafeRepo, isDirectShipRepo } from "../ship-data.ts";
import { repoKey } from "../store/captains.ts";
import { cliCommand, type PluginCliContext, type PluginCliResult } from "@get-bb/plugin-sdk";
import { withCaptainLock } from "../deadline.ts";
import { removeFolder, syncCaptainFolders, type ProjectWithSources } from "../captain-project.ts";
import { tasksOrRefuse } from "../crew.ts";
import { Refusal, render, refuseWith } from "../output.ts";
import {
  repoPolicy,
  applyLink,
  isBlocker,
  planTasksLink,
  resolveBbProject,
  type BbProject,
} from "../repos.ts";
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
      if (captain === null)
        refuseWith(`${acting.name} is no longer a live Captain`, "bb captain status --all");
      return run(captain);
    }),
  );
}

export const bindingOptions = {
  team: { type: "string", description: "Linear team key or UUID (native mode)" },
  unbound: { type: "boolean", description: "Add without a Linear team (native mode)" },
} as const;

async function findRegisteredRepo(
  deps: CommandDeps,
  captain: Captain,
  address: string,
  matchKey: boolean,
): Promise<Repo | undefined> {
  const upper = address.toUpperCase();
  const direct = captain.repos.find(
    (r) => r.bbProjectId === address || (matchKey && repoKey(r) === upper),
  );
  if (direct) return direct;
  const resolved = resolveBbProject(address, await deps.bb.sdk.projects.list());
  if ("blocker" in resolved) {
    if (!matchKey) throw new Refusal([resolved.blocker]);
    return undefined;
  }
  return captain.repos.find((r) => r.bbProjectId === resolved.project.id);
}

function saveRepos(deps: CommandDeps, captainId: string, repo: Repo, next: Repo[]) {
  deps.store.putRepo(captainId, repo);
  deps.registry.setRepos(captainId, next);
}

type AddCtx = {
  deps: CommandDeps;
  captain: Captain;
  project: BbProject;
  current: Repo | undefined;
  options: { tasks?: string; team?: string; unbound?: boolean; json: boolean };
  projects: readonly ProjectWithSources[];
};

async function addNative({ deps, captain, project, current, options, projects }: AddCtx) {
  if (options.tasks !== undefined)
    refuseWith("--tasks requires legacy mode", "use --team or --unbound");
  if (current && (options.team !== undefined || options.unbound))
    refuseWith("repo already registered", `bb captain repo bind ${project.id} --team <uuid>`);
  const repo =
    current ?? (await tasksOrRefuse(() => deps.native!.plan(project.id, options, captain.repos)));
  if (!current) saveRepos(deps, captain.threadId, repo, [...captain.repos, repo]);
  return render(
    [repoItem(repo, current ? "exists" : "added", project.name)],
    options.json,
    await folderNotes(deps, captain, [repo], projects),
  );
}

async function addLegacy({ deps, captain, project, current, options, projects }: AddCtx) {
  if (options.team !== undefined || options.unbound)
    refuseWith("native options require v2", "use --tasks");
  const key = options.tasks?.trim().toUpperCase();
  if (current !== undefined && (key === undefined || key === repoKey(current))) {
    // Linked already, but an earlier add may have left its folder off: add it now.
    return render(
      [repoItem(current, "exists", project.name)],
      options.json,
      await folderNotes(deps, captain, [current], projects),
    );
  }
  const tasksProjects = await tasksOrRefuse(() => deps.tasks.listProjects());
  const plan = planTasksLink(
    project,
    tasksProjects,
    key,
    new Set(tasksProjects.map((e) => e.prefix)),
  );
  if (isBlocker(plan)) throw new Refusal([plan]);
  const { repo, note } = await tasksOrRefuse(() => applyLink(deps.tasks, project, plan));
  saveRepos(deps, captain.threadId, repo, [
    ...captain.repos.filter((entry) => entry.bbProjectId !== project.id),
    repo,
  ]);
  const notes = [
    ...(note === null ? [] : [note]),
    ...(await folderNotes(deps, captain, [repo], projects)),
  ];
  return render([repoItem(repo, "added", project.name)], options.json, notes);
}

export function repoListCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "List repository bindings or check ship eligibility for one GitHub repo",
    options: {
      ...CAPTAIN_JSON_OPTIONS,
      repo: {
        type: "string",
        description:
          "GitHub owner/repo. Direct eligibility still requires Remote: direct ship and no open PR.",
      },
    },
    run: (input, ctx) =>
      runCaptainCommand(deps, "captain repo list", ctx, input.options, async ({ captain }) => {
        const name = input.options.repo;
        if (name !== undefined) {
          if (!isSafeRepo(name)) refuseWith("Invalid repository", "use --repo owner/repo");
          const info = await deps.ship.provider
            .readRepoInfo(name, AbortSignal.timeout(10000))
            .catch(() =>
              refuseWith(
                "Cannot verify GitHub repository",
                "check the Drive Repo line and GitHub access, then retry",
              ),
            );
          const shipPath = isDirectShipRepo(info) ? "direct" : "pr";
          return render(
            [
              {
                id: info.nameWithOwner,
                ok: true,
                state: shipPath,
                detail: info.isFork ? `fork of ${info.parent ?? "unknown"}` : "non-fork",
                data: { ...info, shipPath },
              },
            ],
            input.options.json,
          );
        }
        return render(
          captain.repos.map((r) => {
            const item = repoItem(r, repoKey(r) ? "bound" : "unbound", null);
            const { driveFile } = repoPolicy(
              deps.drive,
              deps.registry.driveDir(captain.threadId),
              r,
            );
            return {
              ...item,
              detail: item.detail + "  " + driveFile,
              data: { ...item.data, driveFile },
            };
          }),
          input.options.json,
        );
      }),
  });
}

export function repoBindCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Bind a registered bb project to a Linear team",
    positionals: [PROJECT],
    options: { ...CAPTAIN_JSON_OPTIONS, team: { ...bindingOptions.team, required: true } },
    run: (input, ctx) =>
      runLockedRepo(deps, "captain repo bind", ctx, input.options, async (captain) => {
        if (!deps.native) refuseWith("Binding requires native mode", "bb captain repo list");
        const current = await findRegisteredRepo(
          deps,
          captain,
          input.positionals.project.trim(),
          false,
        );
        if (!current) refuseWith("Unknown bb project ID", "bb captain repo list");
        const repo = await tasksOrRefuse(() =>
          deps.native!.plan(current.bbProjectId, input.options, captain.repos),
        );
        const bound = { ...repo, tasksProjectKey: current.tasksProjectKey };
        saveRepos(
          deps,
          captain.threadId,
          bound,
          captain.repos.map((r) => (r === current ? bound : r)),
        );
        return render([repoItem(bound, "bound", null)], input.options.json);
      }),
  });
}

export function repoAddCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Add a repo to the Captain, using --team or --unbound",
    positionals: [PROJECT],
    options: {
      ...bindingOptions,
      tasks: {
        type: "string",
        placeholder: "KEY",
        description: "Legacy only: project key to link or create",
      },
      ...CAPTAIN_JSON_OPTIONS,
    },
    run: (input, ctx) =>
      runLockedRepo(deps, "captain repo add", ctx, input.options, async (captain) => {
        const projects = await deps.bb.sdk.projects.list();
        const resolved = resolveBbProject(input.positionals.project, projects);
        if ("blocker" in resolved) throw new Refusal([resolved.blocker]);
        const current = captain.repos.find((r) => r.bbProjectId === resolved.project.id);
        return (deps.native ? addNative : addLegacy)({
          deps,
          captain,
          project: resolved.project,
          current,
          options: input.options,
          projects,
        });
      }),
  });
}

export function repoRemoveCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Remove a repo from the Captain; its tasks stay in Tasks",
    positionals: [{ ...PROJECT, description: "A bb project id or name, or its team key" }],
    options: CAPTAIN_JSON_OPTIONS,
    run: (input, ctx) =>
      runLockedRepo(deps, "captain repo remove", ctx, input.options, async (captain) => {
        const address = input.positionals.project.trim();
        if (
          deps.native &&
          captain.repos.filter((r) => repoKey(r) === address.toUpperCase()).length > 1
        )
          refuseWith("ambiguous team key", "pass the bb project ID");
        const repo = await findRegisteredRepo(deps, captain, address, true);
        if (repo === undefined)
          return render(
            [{ id: address, ok: true, state: "absent", detail: "not one of this Captain's repos" }],
            input.options.json,
          );
        if (!deps.native && captain.repos.length === 1)
          refuseWith(
            `${repoKey(repo) ?? repo.bbProjectId} is this Captain's only repo`,
            "bb captain repo add <project> first, or bb captain archive",
          );
        const rest = captain.repos.filter((entry) => entry.bbProjectId !== repo.bbProjectId);
        // The folder goes first, and the record only once bb confirms it: a
        // record dropped first would leave the checkout writable with nothing to retry.
        await removeRepoFolder(deps, captain, repo, rest);
        deps.store.removeRepo(captain.threadId, repo.bbProjectId);
        deps.registry.setRepos(captain.threadId, rest);
        return render([repoItem(repo, "removed", null)], input.options.json);
      }),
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
  if (
    rest.some((e) => deps.store.repoFolder(captain.threadId, e.bbProjectId)?.path === folder.path)
  )
    return;
  const { primaryHostId } = await deps.bb.sdk.system.config();
  const removal = await removeFolder(deps, captain.homeProjectId, primaryHostId ?? "", folder);
  if (!removal.removed) {
    const label = repoKey(removed) ?? removed.bbProjectId;
    refuseWith(
      `${label} is still a folder of the Captain's project: ${removal.warning ?? "not confirmed"}`,
      `rerun bb captain repo remove ${label}`,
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
