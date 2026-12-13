import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createKeyedLock, errorMessage, httpStatus } from "./deadline.ts";
import type { Captain, Registry } from "./registry.ts";
import type { RepoFolder, Store } from "./store.ts";

/*
 * Each Captain started since BBP-292 lives in its own bb project: its main
 * folder is `<captainsDir>/<slug>`, and its Drive and each repo's checkout on
 * the server's machine are that project's extra folders (bb #8007).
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

export type ProjectSource = { id: string; hostId: string; path: string; isDefault?: boolean };
export type ProjectWithSources = { id: string; name: string; sources?: readonly ProjectSource[] };

export type ProjectDeps = {
  bb: Pick<BbPluginApi, "sdk">;
  store: Pick<Store, "allCaptains" | "repoFolder" | "setRepoFolder">;
  registry: Pick<Registry, "driveDir">;
  captainsDir: string;
};

export function foldersArea(bb: Pick<BbPluginApi, "sdk">): FoldersArea | null {
  const sources = bb.sdk.projects.sources as unknown as { experimental_folders?: FoldersArea };
  return sources.experimental_folders ?? null;
}

const NO_FOLDERS = "this bb has no project folders (bb 0.51 or later adds them)";

/** bb's code for a folder path the source already lists; its folder limit is a 409 too, with another code. */
const DUPLICATE_FOLDER = "project_source_folder_conflict";

/** A Captain's own project, with its source on the server's machine when bb returned it. */
export type CaptainProject = { projectId: string; path: string; source: ProjectSource | null };

/** A Captain's project name, as the sidebar shows it. */
const captainProjectName = (name: string) => `${name} Captain`;

/** A folder name for a Captain: its name in lowercase, other characters as `-`. */
export function captainSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug === "" ? "captain" : slug.slice(0, 60);
}

const withAllocateLock = createKeyedLock();

export function ensureCaptainProject(
  deps: Pick<ProjectDeps, "bb" | "captainsDir" | "store">,
  args: { name: string; hostId: string },
): Promise<CaptainProject> {
  return withAllocateLock("allocate", async () => {
    const projects = (await deps.bb.sdk.projects.list()) as ProjectWithSources[];
    const known = new Set([
      ...projects.map((project) => project.id),
      ...deps.store.allCaptains().map((captain) => captain.homeProjectId),
    ]);
    const used = new Set(
      projects.flatMap((project) => (project.sources ?? []).map((source) => source.path)),
    );
    const name = captainProjectName(args.name);
    const slug = captainSlug(args.name);
    for (let n = 1; n <= 100; n += 1) {
      const path = join(deps.captainsDir, n === 1 ? slug : `${slug}-${n}`);
      const hasFiles = await readdir(path).then(
        (entries) => entries.length > 0,
        () => false,
      );
      if (used.has(path) || hasFiles) continue;
      await mkdir(path, { recursive: true });
      const project = (await deps.bb.sdk.projects.create({
        name,
        source: { type: "local_path", hostId: args.hostId, path },
      })) as ProjectWithSources;
      if (known.has(project.id) || project.name !== name) continue;
      return { projectId: project.id, path, source: sourceOn(project, args.hostId) };
    }
    throw new Error(`no free folder for ${args.name} under ${deps.captainsDir}`);
  });
}

/** The project's source on a machine, or null when it has none there. */
function sourceOn(project: ProjectWithSources, hostId: string): ProjectSource | null {
  return project.sources?.find((source) => source.hostId === hostId) ?? null;
}

/**
 * The Captain project's source on the Captain's machine, where its Drive and
 * repo checkouts are: from `known`, else from `projects` when the caller
 * listed them, else from `projects.get`.
 */
async function captainSource(
  deps: Pick<ProjectDeps, "bb">,
  projectId: string,
  hostId: string,
  given: { known?: ProjectSource | null; projects?: readonly ProjectWithSources[] | null },
): Promise<ProjectSource | { warning: string }> {
  if (given.known != null && given.known.hostId === hostId) return given.known;
  const project =
    given.projects?.find((each) => each.id === projectId) ??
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
      const source = await captainSource(deps, projectId, hostId, {});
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
    driveDir?: string | null;
    drive?: boolean;
    source?: ProjectSource | null;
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
      const dir = options.driveDir ?? deps.registry.driveDir(captain.threadId);
      if (dir !== null) drive.push(dir);
      else warnings.push("Drive folder not added: thread storage is not known yet");
    }
    const projects =
      captain.repos.length > 0 ? await listProjects(deps.bb, options.projects, warnings) : null;
    const repoPaths = collectRepoPaths(captain.repos, options.hostId, projects, warnings);
    const source = await captainSource(deps, captain.homeProjectId, options.hostId, {
      known: options.source,
      projects,
    });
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
