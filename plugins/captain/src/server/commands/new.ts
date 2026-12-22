import { bindingOptions } from "./repo.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { join } from "node:path";
import { CAPTAIN_NAME_MAX, CAPTAINS_TAG } from "../../contract/rpc.ts";
import { markPersonFacing } from "../audience.ts";
import { readCallerFile, refuseCrew } from "../caller.ts";
import { tasksBlocker } from "../crew.ts";
import { DRIVE_FILES } from "../drive.ts";
import { withCaptainLock } from "../deadline.ts";
import { refuse, Refusal, render, type Blocker } from "../output.ts";
import type { Repo } from "../store.ts";
import {
  applyLink,
  isBlocker,
  planTasksLink,
  resolveBbProject,
  type BbProject,
  type LinkPlan,
} from "../repos.ts";
import { setPushLevel } from "../push.ts";
import { V1_PRESETS } from "../roles.ts";
import { type TasksPreset, TasksError, type TasksProject } from "../tasks-client.ts";
import { ensureStorageRoot, JSON_OPTION, type CommandDeps } from "./deps.ts";
import { refreshIcon } from "../icon.ts";
import {
  ensureCaptainProject,
  syncCaptainFolders,
  type ProjectWithSources,
} from "../captain-project.ts";
import type { Captain } from "../registry.ts";

/** What starting a Captain asks for; without `promptFile` the first message is `first-turn`. */
export type CaptainRequest = {
  team?: string;
  unbound?: boolean;
  name: string;
  repos: readonly string[];
  promptFile?: { path: string; read: () => Promise<string> };
};

/** A started or converged Captain. Steps after the spawn warn rather than fail. */
export type StartedCaptain = {
  threadId: string;
  state: "started" | "exists";
  name: string;
  homeProjectId: string;
  repos: Repo[];
  presetsCreated: string[];
  warnings: string[];
  /** Links and presets made, and the warnings, as `new` prints them. */
  notes: string[];
};

/**
 * Start a Captain, or converge the live one with this name: the one path the
 * CLI's `new` and the app's New Captain take. A refusal names every blocker
 * and changes nothing.
 */
export async function startCaptain(
  deps: CommandDeps,
  request: CaptainRequest,
): Promise<{ ok: true; captain: StartedCaptain } | { ok: false; blockers: Blocker[] }> {
  const planned = await plan(deps, request);
  if ("blockers" in planned) return { ok: false, blockers: planned.blockers };
  return { ok: true, captain: await apply(deps, planned) };
}

type Plan = {
  name: string;
  hostId: string;
  storageRoot: string;
  prompt: string;
  nativeRepos: Repo[];
  links: { project: BbProject; plan: LinkPlan }[];
  presets: TasksPreset[];
  /** `projects.list` as the plan read it, reused for the folder sync. */
  projects: readonly ProjectWithSources[];
};

export function newCommand(deps: CommandDeps) {
  return cliCommand({
    summary: "Start a Captain thread on the bb server's machine, with its Drive and presets",
    options: {
      ...bindingOptions,
      name: {
        type: "string",
        required: true,
        placeholder: "name",
        description:
          "The Captain's name, at most 80 characters; rerunning with a live name converges it",
      },
      repo: {
        type: "string",
        repeatable: true,
        split: ",",
        placeholder: "project",
        aliases: ["repos", "project"],
        description:
          "A bb project (id or name) this Captain directs; repeat or comma-separate; at least one",
      },
      "prompt-file": {
        type: "string",
        placeholder: "path",
        description: "The first message, read from this UTF-8 file on the invoking machine",
      },
      json: JSON_OPTION,
    },
    async run(input, ctx) {
      const json = input.options.json;
      // Crew would start or reconfigure a Captain that acts for them.
      await refuseCrew(deps, ctx, "start a Captain");
      const path = input.options["prompt-file"];
      const started = await startCaptain(deps, {
        name: input.options.name,
        repos: input.options.repo,
        team: input.options.team,
        unbound: input.options.unbound,
        ...(path === undefined
          ? {}
          : { promptFile: { path, read: () => readCallerFile(deps.bb, ctx, path) } }),
      });
      if (!started.ok) return refuse("captain new", started.blockers, json);
      const { notes, threadId, state, ...data } = started.captain;
      return render([{ id: threadId, ok: true, state, detail: data.name, data }], json, notes);
    },
  });
}

function resolveUniqueProjects(
  addresses: readonly string[],
  bbProjects: readonly BbProject[],
  blockers: Blocker[],
) {
  const seen = new Map<string, BbProject>();
  for (const address of addresses) {
    const resolved = resolveBbProject(address, bbProjects);
    if ("blocker" in resolved) blockers.push(resolved.blocker);
    else if (!seen.has(resolved.project.id)) seen.set(resolved.project.id, resolved.project);
  }
  return [...seen.values()];
}

async function readPlanPrompt(
  deps: CommandDeps,
  args: CaptainRequest,
  name: string,
  blockers: Blocker[],
) {
  try {
    const prompt = args.promptFile
      ? await args.promptFile.read()
      : deps.files.read("first-turn", { name });
    if (args.promptFile && prompt.trim() === "")
      blockers.push({
        reason: `${args.promptFile.path} is empty`,
        fix: "write the Captain's purpose into it",
      });
    return prompt;
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    blockers.push(...error.blockers);
    return "";
  }
}

/** Read and check everything before changing anything; collect every blocker. */
async function plan(
  deps: CommandDeps,
  args: CaptainRequest,
): Promise<Plan | { blockers: Blocker[] }> {
  const blockers: Blocker[] = [];
  const name = args.name.trim();
  if (name === "" || name.length > CAPTAIN_NAME_MAX || /[\r\n]/u.test(name))
    blockers.push({
      reason: `a Captain name is one line of 1 to ${CAPTAIN_NAME_MAX} characters`,
      fix: "pass --name <name>",
    });
  if (args.repos.length === 0)
    blockers.push({ reason: "a Captain directs at least one repo", fix: "pass --repo <project>" });
  const { primaryHostId } = await deps.bb.sdk.system.config();
  const storageRoot = primaryHostId === null ? null : await ensureStorageRoot(deps);
  if (primaryHostId === null || storageRoot === null)
    blockers.push({
      reason: "the bb server's machine has no thread storage yet",
      fix: "bb host list",
    });
  const tasksProjects = deps.native
    ? ([] as TasksProject[])
    : await tasksRead(() => deps.tasks.listProjects(), blockers);
  const presets =
    deps.native || tasksProjects === null
      ? deps.native
        ? ([] as TasksPreset[])
        : null
      : await tasksRead(
          async () =>
            deps.store.roleExecution().importedAt === null ? deps.tasks.listPresets() : [],
          blockers,
        );
  const bbProjects = args.repos.length === 0 ? [] : await deps.bb.sdk.projects.list();
  const projects = resolveUniqueProjects(args.repos, bbProjects, blockers);
  const links = deps.native ? [] : planLinks(projects, tasksProjects, blockers);
  const nativeRepos = await planNative(deps, args, projects, blockers);
  const prompt = await readPlanPrompt(deps, args, name, blockers);
  if (blockers.length > 0 || primaryHostId === null || storageRoot === null || presets === null)
    return { blockers };
  return {
    name,
    hostId: primaryHostId,
    storageRoot,
    prompt,
    links,
    nativeRepos,
    presets,
    projects: bbProjects as ProjectWithSources[],
  };
}

async function tasksRead<T>(read: () => Promise<T>, blockers: Blocker[]): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof TasksError)) throw error;
    blockers.push(tasksBlocker(error));
    return null;
  }
}

function planLinks(
  projects: readonly BbProject[],
  tasksProjects: readonly TasksProject[] | null,
  blockers: Blocker[],
) {
  if (tasksProjects === null) return [];
  const used = new Set(tasksProjects.map((p) => p.prefix));
  const links: { project: BbProject; plan: LinkPlan }[] = [];
  for (const project of projects) {
    const planned = planTasksLink(project, tasksProjects, undefined, used);
    if (isBlocker(planned)) blockers.push(planned);
    else links.push({ project, plan: planned });
  }
  return links;
}

/**
 * Spawn the Captain, or converge the live one with this name, then set up its
 * Drive, push level, GenUI mark and presets. Steps after the spawn warn rather
 * than fail, and each converges on a rerun.
 *
 * A new Captain spawns with its first message held, and that message is sent
 * only after the GenUI mark and the registry entry are written: bb resolves a
 * session's plugin configuration when the turn starts, so a turn started
 * earlier would run without GenUI and without the Captain's own tools.
 */
async function apply(deps: CommandDeps, planned: Plan): Promise<StartedCaptain> {
  const found = deps.registry.byName(planned.name);
  if (found === null) return applyTo(deps, planned, null);
  // Converging a live Captain writes its repos: one write at a time, as `repo add` and `remove`.
  return withCaptainLock(found.threadId, async () =>
    applyTo(deps, planned, deps.registry.get(found.threadId)),
  );
}

async function finalizeCaptain(
  deps: CommandDeps,
  captain: Captain,
  isNew: boolean,
  existingPresets: readonly TasksPreset[],
) {
  const { bb } = deps;
  bb.rpc.experimental_invalidate([CAPTAINS_TAG]);
  refreshIcon(deps, captain.threadId);
  // Also on a rerun, so `new` converges a Captain started before the mark.
  const stepWarnings = [
    await setPushLevel(bb, captain.threadId),
    await markPersonFacing(bb, captain.threadId),
    ...(isNew ? [await releaseFirstTurn(deps, captain.threadId)] : []),
  ].filter((w): w is string => w !== null);
  const seeded = await deps.routines.seedDefaults({
    threadId: captain.threadId,
    name: captain.name,
    homeProjectId: captain.homeProjectId,
  });
  const presets = deps.native
    ? { created: [], warnings: [] }
    : await createMissingPresets(deps, existingPresets);
  return {
    presetsCreated: presets.created,
    warnings: [...stepWarnings, ...seeded.warnings, ...presets.warnings],
  };
}

async function applyTo(
  deps: CommandDeps,
  planned: Plan,
  existing: Captain | null,
): Promise<StartedCaptain> {
  const notes: string[] = [];
  // A rerun keeps the Captain's home: a thread cannot change project, and one started in the
  // shared "Captains" project stays there until bb can move a thread between projects. A new Captain gets its own.
  const home = existing
    ? { id: existing.homeProjectId, ownProject: existing.ownProject === true, source: null }
    : await ensureCaptainProject(deps, { name: planned.name, hostId: planned.hostId }).then(
        (m) => ({
          id: m.projectId,
          ownProject: true,
          source: m.source,
        }),
      );
  const repos = new Map((existing?.repos ?? []).map((repo) => [repo.bbProjectId, repo]));
  for (const repo of planned.nativeRepos)
    if (!repos.has(repo.bbProjectId)) repos.set(repo.bbProjectId, repo);
  for (const { project, plan: link } of planned.links) {
    const { repo, note } = await applyLink(deps.tasks, project, link);
    repos.set(repo.bbProjectId, repo);
    if (note !== null) notes.push(note);
  }

  const threadId = existing?.threadId ?? (await spawnCaptain(deps, planned, home.id));
  const captain = {
    threadId,
    name: existing?.name ?? planned.name,
    homeProjectId: home.id,
    createdAt: existing?.createdAt ?? deps.now(),
    repos: [...repos.values()],
    ownProject: home.ownProject,
  };
  deps.registry.put(captain);
  const driveDir = join(planned.storageRoot, threadId);
  // Before the first turn is released: bb applies a project's folders when a turn starts.
  const setupWarnings = [
    ...createDriveFiles(deps, driveDir),
    ...(await syncCaptainFolders(deps, captain, {
      hostId: planned.hostId,
      driveDir,
      source: home.source,
      projects: planned.projects,
    })),
  ];
  const finalized = await finalizeCaptain(deps, captain, existing === null, planned.presets);
  const warnings = [...setupWarnings, ...finalized.warnings];
  if (finalized.presetsCreated.length > 0)
    notes.push(`created presets ${finalized.presetsCreated.join(", ")}`);
  notes.push(...warnings.map((warning) => `warning: ${warning}`));

  return {
    threadId,
    state: existing === null ? "started" : "exists",
    name: planned.name,
    homeProjectId: home.id,
    repos: captain.repos,
    presetsCreated: finalized.presetsCreated,
    warnings,
    notes,
  };
}

async function spawnCaptain(deps: CommandDeps, planned: Plan, projectId: string): Promise<string> {
  const thread = await deps.bb.sdk.threads.spawn({
    projectId,
    // Fixed, not checked: the Drive and `configure` need the server's disk, and
    // the Captain rules need Claude Code's background subagents.
    environment: {
      type: "host",
      hostId: planned.hostId,
      workspace: { type: "unmanaged", path: null },
    },
    // Opus at high scored best of the efforts tried in scripts/captain-eval (on Opus 5.5).
    providerId: "claude-code",
    model: "claude-opus-5-6",
    reasoningLevel: "high",
    // The user's call: Captains run unattended, and auto mode's classifier
    // refused their own `bb tasks show`.
    permissionMode: "full",
    // The sidebar icon marks it as a Captain, so the title is the name alone.
    title: planned.name,
    prompt: planned.prompt,
    pinned: true,
    pluginMetadata: { captain: { name: planned.name } },
    // Held so no turn starts before `apply` marks the thread; `releaseFirstTurn` sends it.
    sendAt: deps.now() + FIRST_TURN_HOLD_MS,
  });
  return thread.id;
}

/** How long a new Captain's first message waits if sending it now fails. */
const FIRST_TURN_HOLD_MS = 60_000;

/**
 * Send a new Captain's held first message now. Only the row Captain's own
 * `sendAt` holds is sent: a row another plugin or bb holds keeps its wait,
 * since send-now would override it. Returns a warning instead of failing.
 */
async function releaseFirstTurn(deps: CommandDeps, threadId: string): Promise<string | null> {
  try {
    const rows = await deps.bb.sdk.threads.queuedMessages.list({ threadId });
    for (const row of rows.filter((entry) => entry.waitingOn?.kind === "time")) {
      await deps.bb.sdk.threads.queuedMessages.send({
        threadId,
        queuedMessageId: row.id,
        mode: "auto",
      });
    }
    return null;
  } catch (error) {
    return `first message of ${threadId} not sent now; it starts when bb sends it: ${(error as Error).message}`;
  }
}

/** Create-only, so a rerun never clobbers what the Captain's first turn wrote. */
function createDriveFiles(deps: CommandDeps, dir: string): string[] {
  const warnings: string[] = [];
  for (const file of DRIVE_FILES) {
    try {
      deps.drive.write(join(dir, file), "", { createOnly: true });
    } catch (error) {
      warnings.push(`could not create ${file} in the Drive: ${(error as Error).message}`);
    }
  }
  return warnings;
}

/** Presets are global in Tasks with unique names, matched case-insensitively; existing ones are left alone. */
async function createMissingPresets(deps: CommandDeps, existing: readonly TasksPreset[]) {
  const names = new Set(existing.map((preset) => preset.name.toLowerCase()));
  const created: string[] = [];
  const warnings: string[] = [];
  for (const spec of V1_PRESETS.filter((preset) => !names.has(preset.name.toLowerCase()))) {
    try {
      if (deps.store.roleExecution().importedAt !== null) break;
      await deps.tasks.createPreset(spec);
      created.push(spec.name);
    } catch (error) {
      warnings.push(`preset ${spec.name} not created: ${(error as Error).message}`);
    }
  }
  return { created, warnings };
}

async function planNative(
  deps: CommandDeps,
  args: CaptainRequest,
  projects: readonly BbProject[],
  blockers: Blocker[],
) {
  const hasNativeFlags = args.team !== undefined || args.unbound;
  if (!deps.native) {
    if (hasNativeFlags)
      blockers.push({ reason: "native options require v2", fix: "omit --team and --unbound" });
    return [];
  }
  const existing = deps.registry.byName(args.name.trim())?.repos ?? [];
  if (args.team !== undefined && args.repos.length !== 1)
    blockers.push({
      reason: "--team selects a single repo",
      fix: "add others with bb captain repo add",
    });
  const nativeRepos: Repo[] = [];
  for (const { id } of projects) {
    if (existing.some((r) => r.bbProjectId === id)) {
      if (hasNativeFlags)
        blockers.push({
          reason: "repo already registered",
          fix: `bb captain repo bind ${id} --team <uuid>`,
        });
      continue;
    }
    const repo = await tasksRead(
      () => deps.native!.plan(id, args, [...existing, ...nativeRepos]),
      blockers,
    );
    if (repo) nativeRepos.push(repo);
  }
  return nativeRepos;
}
