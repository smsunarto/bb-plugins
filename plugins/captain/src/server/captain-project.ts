import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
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

function foldersArea(bb: Pick<BbPluginApi, "sdk">): FoldersArea | null {
  const sources = bb.sdk.projects.sources as unknown as { experimental_folders?: FoldersArea };
  return sources.experimental_folders ?? null;
}

const NO_FOLDERS = "this bb has no project folders (bb 0.51 or later adds them)";

/** bb's code for a folder path the source already lists; its folder limit is a 409 too, with another code. */
const DUPLICATE_FOLDER = "project_source_folder_conflict";

/** A Captain's own project, with its source on the server's machine when bb returned it. */
export type CaptainProject = { projectId: string; path: string; source: ProjectSource | null };

/** A Captain's project name, as the sidebar shows it. */
export const captainProjectName = (name: string) => `${name} Captain`;

/** A folder name for a Captain: its name in lowercase, other characters as `-`. */
export function captainSlug(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return slug === "" ? "captain" : slug.slice(0, 60);
}

/** One allocation at a time in this server, so two Captains named alike never race for one folder. */
let allocating: Promise<unknown> = Promise.resolve();

async function hasEntries(path: string): Promise<boolean> {
  try {
    return (await readdir(path)).length > 0;
  } catch {
    return false;
  }
}

/**
 * Create the Captain's own project in a folder no bb project uses yet. bb
 * returns the existing project for a path it already has, so the folder is
 * chosen from what `projects.list` shows on this machine, skipping a folder
 * with files in it, as `<slug>`, `<slug>-2`, …; a create that still returns a
 * project this call did not make is skipped too. `onPath` records the folder
 * before the create, so a caller that stops part-way knows which it took.
 */
export function ensureCaptainProject(
  deps: Pick<ProjectDeps, "bb" | "captainsDir" | "store">,
  args: { name: string; hostId: string; onPath?: (path: string) => void },
): Promise<CaptainProject> {
  const run = allocating.then(() => allocate(deps, args));
  allocating = run.catch(() => undefined);
  return run;
}

async function allocate(
  deps: Pick<ProjectDeps, "bb" | "captainsDir" | "store">,
  args: { name: string; hostId: string; onPath?: (path: string) => void },
): Promise<CaptainProject> {
  const projects = (await deps.bb.sdk.projects.list()) as ProjectWithSources[];
  // Every project bb lists, and every Captain's home, archived ones included.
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
    if (used.has(path) || (await hasEntries(path))) continue;
    await mkdir(path, { recursive: true });
    args.onPath?.(path);
    const project = (await deps.bb.sdk.projects.create({
      name,
      source: { type: "local_path", hostId: args.hostId, path },
    })) as ProjectWithSources;
    // Someone else's project at this path, made since the list: not ours to take.
    if (known.has(project.id) || project.name !== name) continue;
    return { projectId: project.id, path, source: sourceOn(project, args.hostId) };
  }
  throw new Error(`no free folder for ${args.name} under ${deps.captainsDir}`);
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

/** A repo's checkout on the Captain's machine, or a warning naming why it has none. */
export async function repoCheckout(
  deps: Pick<ProjectDeps, "bb">,
  bbProjectId: string,
  hostId: string,
  projects?: readonly ProjectWithSources[],
): Promise<{ path: string } | { warning: string }> {
  const listed = projects ?? ((await deps.bb.sdk.projects.list()) as ProjectWithSources[]);
  const project = listed.find((each) => each.id === bbProjectId);
  const source = project === undefined ? null : sourceOn(project, hostId);
  if (source === null) {
    return {
      warning: `${project?.name ?? bbProjectId} has no checkout on the bb server's machine; no folder added`,
    };
  }
  return { path: source.path };
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;
const isDuplicate = (error: unknown) =>
  (error as { status?: number; code?: string | null }).status === 409 &&
  (error as { code?: string | null }).code === DUPLICATE_FOLDER;

/**
 * Add folders to one source of a Captain's project; a path bb already lists
 * counts as added. bb's folder limit is a lasting condition and is `limited`;
 * any other refusal is `failed`.
 */
async function addFolders(
  folders: FoldersArea,
  projectId: string,
  source: ProjectSource,
  paths: readonly string[],
): Promise<{ listed: Set<string>; limited: string[]; failed: string[] }> {
  const listed = new Set(
    (await folders.list({ projectId, sourceId: source.id })).map((folder) => folder.path),
  );
  const limited: string[] = [];
  const failed: string[] = [];
  for (const path of paths) {
    if (listed.has(path) || path === source.path) continue;
    try {
      await folders.add({ projectId, sourceId: source.id, path });
      listed.add(path);
    } catch (error) {
      // Only bb's duplicate code means it is there; its folder limit is a 409 as well.
      if (isDuplicate(error)) listed.add(path);
      else if (statusOf(error) === 409) limited.push(`folder ${path} not added: ${message(error)}`);
      else failed.push(`folder ${path} not added: ${message(error)}`);
    }
  }
  return { listed, limited, failed };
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
    // bb answers 404 for a source (or project) it deleted, and its folders went with it.
    if (statusOf(error) === 404) return { removed: true, warning: null };
    return failed(message(error));
  }
}

/**
 * Converge a Captain's project folders: its Drive, then each repo's checkout
 * on the Captain's machine, recording each repo's folder and source so `repo
 * remove` takes off exactly that one. When a repo's checkout moved, the old
 * recorded folder is removed before the new one is recorded. The Drive needs
 * no project list: a list that fails still adds it. A Captain in the shared
 * project gets none, since every Captain there would see them. Never throws:
 * returns warnings.
 */
export async function syncCaptainFolders(
  deps: ProjectDeps,
  captain: Pick<Captain, "threadId" | "homeProjectId" | "ownProject" | "repos">,
  options: {
    hostId: string;
    driveDir?: string | null;
    drive?: boolean;
    /** The project's source when the caller already has it, saving a read. */
    source?: ProjectSource | null;
    /** `projects.list` when the caller already read it. */
    projects?: readonly ProjectWithSources[];
    /**
     * Throw when a bb call failed, so the caller can retry; lasting conditions
     * (no folder API, the folder limit, a repo with no checkout here) stay warnings.
     */
    strict?: boolean;
  },
): Promise<string[]> {
  const report = await syncFolders(deps, captain, options);
  if (options.strict === true && report.errors.length > 0) {
    throw new Error(report.errors.join("; "));
  }
  return [...report.warnings, ...report.errors];
}

type FolderReport = { warnings: string[]; errors: string[] };

async function syncFolders(
  deps: ProjectDeps,
  captain: Pick<Captain, "threadId" | "homeProjectId" | "ownProject" | "repos">,
  options: Parameters<typeof syncCaptainFolders>[2],
): Promise<FolderReport> {
  const report: FolderReport = { warnings: [], errors: [] };
  if (captain.ownProject !== true) return report;
  const folders = foldersArea(deps.bb);
  if (folders === null) return { warnings: [`folders not added: ${NO_FOLDERS}`], errors: [] };
  try {
    const drive =
      options.drive === false ? [] : drivePath(deps, captain.threadId, options, report.warnings);
    const projects =
      captain.repos.length > 0 ? await projectList(deps, options.projects, report.errors) : null;
    const repoPaths = await repoFolderPaths(
      deps,
      captain,
      options.hostId,
      projects,
      report.warnings,
    );
    const source = await captainSource(deps, captain.homeProjectId, options.hostId, {
      known: options.source,
      projects,
    });
    if ("warning" in source) {
      report.warnings.push(`folders not added: ${source.warning}`);
      return report;
    }
    const kept = new Set([...drive, ...repoPaths.values()]);
    for (const [bbProjectId, path] of repoPaths) {
      const error = await dropMovedFolder(deps, captain, options.hostId, {
        bbProjectId,
        path,
        kept,
      });
      if (error === null) continue;
      report.errors.push(error);
      repoPaths.delete(bbProjectId);
    }
    const added = await addFolders(folders, captain.homeProjectId, source, [
      ...drive,
      ...repoPaths.values(),
    ]);
    report.warnings.push(...added.limited);
    report.errors.push(...added.failed);
    for (const [bbProjectId, path] of repoPaths) {
      if (!added.listed.has(path)) continue;
      deps.store.setRepoFolder(captain.threadId, bbProjectId, { path, sourceId: source.id });
    }
  } catch (error) {
    report.errors.push(`folders not synced: ${message(error)}`);
  }
  return report;
}

function drivePath(
  deps: ProjectDeps,
  captainId: string,
  options: { driveDir?: string | null },
  warnings: string[],
): string[] {
  const drive = options.driveDir ?? deps.registry.driveDir(captainId);
  if (drive !== null) return [drive];
  warnings.push("Drive folder not added: thread storage is not known yet");
  return [];
}

/** The caller's project list, else a fresh one; null with a warning when bb cannot list them. */
async function projectList(
  deps: Pick<ProjectDeps, "bb">,
  given: readonly ProjectWithSources[] | undefined,
  warnings: string[],
): Promise<readonly ProjectWithSources[] | null> {
  if (given !== undefined) return given;
  try {
    return (await deps.bb.sdk.projects.list()) as ProjectWithSources[];
  } catch (error) {
    warnings.push(`repo folders not synced: ${message(error)}`);
    return null;
  }
}

/** Each repo's checkout path on the Captain's machine, by bb project id. */
async function repoFolderPaths(
  deps: ProjectDeps,
  captain: Pick<Captain, "repos">,
  hostId: string,
  projects: readonly ProjectWithSources[] | null,
  warnings: string[],
): Promise<Map<string, string>> {
  const paths = new Map<string, string>();
  if (projects === null) return paths;
  for (const repo of captain.repos) {
    const checkout = await repoCheckout(deps, repo.bbProjectId, hostId, projects);
    if ("warning" in checkout) warnings.push(checkout.warning);
    else paths.set(repo.bbProjectId, checkout.path);
  }
  return paths;
}

/**
 * A repo whose checkout moved: its recorded folder is removed, and its record
 * cleared, before the new one is added, so an unconfirmed removal never leaves
 * two writable folders with one record. Returns an error, keeping the record
 * and adding nothing, when bb does not confirm the removal.
 */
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
