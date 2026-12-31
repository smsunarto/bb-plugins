import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { mkdir, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { errorMessage, httpStatus } from "../core/errors.ts";
import { createKeyedLock } from "./deadline.ts";
import type { Captain, Registry } from "./registry.ts";
import type { RepoFolder, Store } from "./store.ts";

/*
 * Every Captain lives in one shared bb project, "Captains", whose folder is
 * `captainsDir`. A project's folders reach every thread in it, so the shared
 * project gets none: a Captain reads its Drive and repos by path.
 *
 * A Captain started between BBP-292 and BBP-205 has a project of its own until
 * `bb captain switch-model --shared-project` moves it. Its Drive and each
 * repo's checkout on the server's machine are that project's extra folders
 * (bb #8007), and the folder sync below serves only those Captains.
 *
 * The repo pins Plugin SDK 0.6.157 types, which predate project folders
 * (0.6.187). bb builds the plugin server's `bb.sdk` itself, so on bb 0.51+ the
 * area exists at runtime; these are narrow local copies of the calls used.
 * On older bb it is missing and folder sync warns and skips.
 */

/** `ProjectSourceFolder`, the fields Captain reads. */
export type ProjectFolder = { id: string; path: string };

/** `sdk.projects.sources.experimental_folders`, the calls Captain makes. */
type FoldersArea = {
  list(args: { projectId: string; sourceId: string }): Promise<ProjectFolder[]>;
  add(args: { projectId: string; sourceId: string; path: string }): Promise<ProjectFolder>;
  remove(args: { projectId: string; sourceId: string; folderId: string }): Promise<unknown>;
};

type ProjectSource = { id: string; hostId: string; path: string; isDefault?: boolean };
export type ProjectWithSources = { id: string; name: string; sources?: readonly ProjectSource[] };

export type ProjectDeps = {
  bb: Pick<BbPluginApi, "sdk">;
  store: Pick<Store, "repoFolder" | "setRepoFolder">;
  registry: Pick<Registry, "driveDir">;
};

export function foldersArea(bb: Pick<BbPluginApi, "sdk">): FoldersArea | null {
  const sources = bb.sdk.projects.sources as unknown as { experimental_folders?: FoldersArea };
  return sources.experimental_folders ?? null;
}

const NO_FOLDERS = "this bb has no project folders (bb 0.51 or later adds them)";

/** bb's code for a folder path the source already lists; its folder limit is a 409 too, with another code. */
const DUPLICATE_FOLDER = "project_source_folder_conflict";

const SHARED_PROJECT_NAME = "Captains";

type SharedProjectDeps = { bb: Pick<BbPluginApi, "sdk">; captainsDir: string };

/** The shared project's id, found by its folder so a rename does not matter; null when there is none. */
export async function findSharedProject(
  { bb, captainsDir }: SharedProjectDeps,
  hostId: string,
): Promise<string | null> {
  const projects = (await bb.sdk.projects.list()) as ProjectWithSources[];
  const shared = await canonical(captainsDir);
  for (const { id, sources = [] } of projects)
    for (const source of sources)
      if (source.hostId === hostId && (await canonical(source.path)) === shared) return id;
  return null;
}

/** One spelling for a folder however it is written: a trailing slash, or a link such as macOS `/tmp`. */
const canonical = (path: string) => realpath(path).catch(() => resolve(path));

const withSharedProjectLock = createKeyedLock();

/** The shared project's id, made when missing: once, also for two Captains started together. */
export function ensureSharedProject(deps: SharedProjectDeps, hostId: string): Promise<string> {
  return withSharedProjectLock("shared", async () => {
    const found = await findSharedProject(deps, hostId);
    if (found !== null) return found;
    await mkdir(deps.captainsDir, { recursive: true });
    // bb too answers with the existing project when one already has this folder.
    const project = await deps.bb.sdk.projects.create({
      name: SHARED_PROJECT_NAME,
      source: { type: "local_path", hostId, path: deps.captainsDir },
    });
    return project.id;
  });
}

/** The project's source on a machine, or null when it has none there. */
function sourceOn(project: ProjectWithSources, hostId: string): ProjectSource | null {
  return project.sources?.find((source) => source.hostId === hostId) ?? null;
}

/**
 * The Captain project's source on the Captain's machine, where its Drive and
 * repo checkouts are: from `projects` when the caller listed them, else from
 * `projects.get`.
 */
async function captainSource(
  deps: Pick<ProjectDeps, "bb">,
  projectId: string,
  hostId: string,
  projects?: readonly ProjectWithSources[] | null,
): Promise<ProjectSource | { warning: string }> {
  const project =
    projects?.find((each) => each.id === projectId) ??
    ((await deps.bb.sdk.projects.get({ projectId })) as ProjectWithSources);
  return (
    sourceOn(project, hostId) ?? {
      warning: `project ${projectId} has no folder on the bb server's machine`,
    }
  );
}

const isDuplicate = (error: unknown) =>
  httpStatus(error) === 409 && (error as { code?: string | null }).code === DUPLICATE_FOLDER;

/** Add folders to one source of a Captain's project; a path bb already lists counts as added. */
async function addFolders(
  folders: FoldersArea,
  projectId: string,
  source: ProjectSource,
  paths: readonly string[],
): Promise<{ listed: Set<string>; warnings: string[] }> {
  const listed = new Set(
    (await folders.list({ projectId, sourceId: source.id })).map((folder) => folder.path),
  );
  const warnings: string[] = [];
  for (const path of paths) {
    if (listed.has(path) || path === source.path) continue;
    try {
      await folders.add({ projectId, sourceId: source.id, path });
      listed.add(path);
    } catch (error) {
      if (isDuplicate(error)) listed.add(path);
      else warnings.push(`folder ${path} not added: ${errorMessage(error)}`);
    }
  }
  return { listed, warnings };
}

/**
 * Remove one recorded folder from a Captain's project, from the source it
 * was added to (the one on `hostId` for a record without a source); an absent
 * folder counts as removed. `removed` is false when bb did not confirm it.
 */
export async function removeFolder(
  deps: Pick<ProjectDeps, "bb">,
  projectId: string,
  hostId: string,
  folder: RepoFolder,
): Promise<{ removed: boolean; warning: string | null }> {
  const folders = foldersArea(deps.bb);
  const failed = (reason: string) => ({
    removed: false,
    warning: `folder ${folder.path} not removed: ${reason}`,
  });
  if (folders === null) return failed(NO_FOLDERS);
  try {
    let sourceId = folder.sourceId;
    if (sourceId === null) {
      const source = await captainSource(deps, projectId, hostId);
      if ("warning" in source) return failed(source.warning);
      sourceId = source.id;
    }
    const found = (await folders.list({ projectId, sourceId })).find(
      (each) => each.path === folder.path,
    );
    if (found !== undefined) await folders.remove({ projectId, sourceId, folderId: found.id });
    return { removed: true, warning: null };
  } catch (error) {
    if (httpStatus(error) === 404) return { removed: true, warning: null };
    return failed(errorMessage(error));
  }
}

export async function syncCaptainFolders(
  deps: ProjectDeps,
  captain: Pick<Captain, "threadId" | "homeProjectId" | "ownProject" | "repos">,
  options: {
    hostId: string;
    drive?: boolean;
    projects?: readonly ProjectWithSources[];
  },
): Promise<string[]> {
  if (captain.ownProject !== true) return [];
  const folders = foldersArea(deps.bb);
  if (folders === null) return [`folders not added: ${NO_FOLDERS}`];
  const warnings: string[] = [];
  try {
    const drive: string[] = [];
    if (options.drive !== false) {
      const dir = deps.registry.driveDir(captain.threadId);
      if (dir !== null) drive.push(dir);
      else warnings.push("Drive folder not added: thread storage is not known yet");
    }
    const projects =
      captain.repos.length > 0 ? await listProjects(deps.bb, options.projects, warnings) : null;
    const repoPaths = collectRepoPaths(captain.repos, options.hostId, projects, warnings);
    const source = await captainSource(deps, captain.homeProjectId, options.hostId, projects);
    if ("warning" in source) return [...warnings, `folders not added: ${source.warning}`];
    const kept = new Set([...drive, ...repoPaths.values()]);
    for (const [bbProjectId, path] of repoPaths) {
      const warning = await dropMovedFolder(deps, captain, options.hostId, {
        bbProjectId,
        path,
        kept,
      });
      if (warning === null) continue;
      warnings.push(warning);
      repoPaths.delete(bbProjectId);
    }
    const added = await addFolders(folders, captain.homeProjectId, source, [
      ...drive,
      ...repoPaths.values(),
    ]);
    warnings.push(...added.warnings);
    for (const [bbProjectId, path] of repoPaths) {
      if (!added.listed.has(path)) continue;
      deps.store.setRepoFolder(captain.threadId, bbProjectId, { path, sourceId: source.id });
    }
  } catch (error) {
    warnings.push(`folders not synced: ${errorMessage(error)}`);
  }
  return warnings;
}

async function listProjects(
  bb: Pick<BbPluginApi, "sdk">,
  given: readonly ProjectWithSources[] | undefined,
  warnings: string[],
): Promise<readonly ProjectWithSources[] | null> {
  if (given !== undefined) return given;
  try {
    return (await bb.sdk.projects.list()) as ProjectWithSources[];
  } catch (error) {
    warnings.push(`repo folders not synced: ${errorMessage(error)}`);
    return null;
  }
}

function collectRepoPaths(
  repos: Captain["repos"],
  hostId: string,
  projects: readonly ProjectWithSources[] | null,
  warnings: string[],
): Map<string, string> {
  const paths = new Map<string, string>();
  if (projects === null) return paths;
  for (const repo of repos) {
    const project = projects.find((each) => each.id === repo.bbProjectId);
    const found = project === undefined ? null : sourceOn(project, hostId);
    if (found === null) {
      warnings.push(
        `${project?.name ?? repo.bbProjectId} has no checkout on the bb server's machine; no folder added`,
      );
    } else paths.set(repo.bbProjectId, found.path);
  }
  return paths;
}

async function dropMovedFolder(
  deps: ProjectDeps,
  captain: Pick<Captain, "threadId" | "homeProjectId">,
  hostId: string,
  repo: { bbProjectId: string; path: string; kept: ReadonlySet<string> },
): Promise<string | null> {
  const before = deps.store.repoFolder(captain.threadId, repo.bbProjectId);
  if (before === null || before.path === repo.path) return null;
  if (!repo.kept.has(before.path)) {
    const removal = await removeFolder(deps, captain.homeProjectId, hostId, before);
    if (!removal.removed) {
      return `${removal.warning ?? `folder ${before.path} not removed`}; ${repo.path} is not added until it is; rerun to retry`;
    }
  }
  deps.store.setRepoFolder(captain.threadId, repo.bbProjectId, null);
  return null;
}
