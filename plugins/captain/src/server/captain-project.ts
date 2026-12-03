import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Captain, Registry } from "./registry.ts";
import type { Store } from "./store.ts";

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

type ProjectSource = { id: string; hostId: string; path: string; isDefault?: boolean };
type ProjectWithSources = { id: string; name: string; sources?: readonly ProjectSource[] };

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

/**
 * Find or create the Captain's own project. bb returns the existing project
 * for a path it already has, so a folder another registered Captain's project
 * uses, archived ones included, is skipped for `<slug>-2`, `<slug>-3`, ….
 */
export async function ensureCaptainProject(
  deps: ProjectDeps,
  args: { name: string; hostId: string; reuseFor?: string },
): Promise<CaptainProject> {
  const taken = new Set(
    deps.store
      .allCaptains()
      .filter((captain) => captain.threadId !== args.reuseFor)
      .map((captain) => captain.homeProjectId),
  );
  const slug = captainSlug(args.name);
  for (let n = 1; n <= 100; n += 1) {
    const path = join(deps.captainsDir, n === 1 ? slug : `${slug}-${n}`);
    mkdirSync(path, { recursive: true });
    const project = await deps.bb.sdk.projects.create({
      name: captainProjectName(args.name),
      source: { type: "local_path", hostId: args.hostId, path },
    });
    if (taken.has(project.id)) continue;
    const source = (project.sources as readonly ProjectSource[]).find(
      (each) => each.hostId === args.hostId,
    );
    return { projectId: project.id, path, source: source ?? null };
  }
  throw new Error(`no free folder for ${args.name} under ${deps.captainsDir}`);
}

/** The project's source on a machine, or null when it has none there. */
function sourceOn(project: ProjectWithSources, hostId: string): ProjectSource | null {
  return project.sources?.find((source) => source.hostId === hostId) ?? null;
}

/** The Captain project's own source: the one on the server's machine, where the Captain runs. */
async function captainSource(
  deps: ProjectDeps,
  projectId: string,
  known?: ProjectSource | null,
): Promise<ProjectSource | { warning: string }> {
  if (known !== undefined && known !== null) return known;
  const project = (await deps.bb.sdk.projects.get({ projectId })) as ProjectWithSources;
  const source = project.sources?.find((each) => each.isDefault) ?? project.sources?.[0];
  return source ?? { warning: `project ${projectId} has no folder on any machine` };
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

/** Add folders to a Captain's project; a path already listed counts as added. */
async function addFolders(
  deps: ProjectDeps,
  projectId: string,
  paths: readonly string[],
  known?: ProjectSource | null,
): Promise<{ listed: Set<string>; warnings: string[] }> {
  const folders = foldersArea(deps.bb);
  if (folders === null)
    return { listed: new Set(), warnings: [`folders not added: ${NO_FOLDERS}`] };
  const source = await captainSource(deps, projectId, known);
  if ("warning" in source) {
    return { listed: new Set(), warnings: [`folders not added: ${source.warning}`] };
  }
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
      // A concurrent add of the same path is bb's 409: it is there.
      if ((error as { status?: number }).status === 409) {
        listed.add(path);
        continue;
      }
      warnings.push(`folder ${path} not added: ${message(error)}`);
    }
  }
  return { listed, warnings };
}

/** Remove one folder from a Captain's project by path; an absent one is done. Returns warnings. */
export async function removeFolder(
  deps: ProjectDeps,
  projectId: string,
  path: string,
): Promise<string[]> {
  const folders = foldersArea(deps.bb);
  if (folders === null) return [`folder ${path} not removed: ${NO_FOLDERS}`];
  try {
    const source = await captainSource(deps, projectId);
    if ("warning" in source) return [`folder ${path} not removed: ${source.warning}`];
    const found = (await folders.list({ projectId, sourceId: source.id })).find(
      (folder) => folder.path === path,
    );
    if (found !== undefined) {
      await folders.remove({ projectId, sourceId: source.id, folderId: found.id });
    }
    return [];
  } catch (error) {
    return [`folder ${path} not removed: ${message(error)}`];
  }
}

/**
 * Converge a Captain's project folders: its Drive, then each repo's checkout
 * on the Captain's machine, recording each repo's folder so `repo remove`
 * takes off exactly that path. A Captain in the shared project gets none,
 * since every Captain there would see them. Never throws: returns warnings.
 */
export async function syncCaptainFolders(
  deps: ProjectDeps,
  captain: Pick<Captain, "threadId" | "homeProjectId" | "ownProject" | "repos">,
  options: {
    hostId: string;
    driveDir?: string | null;
    drive?: boolean;
    /** The project's source when the caller already has it, saving a `projects.get`. */
    source?: ProjectSource | null;
  },
): Promise<string[]> {
  if (captain.ownProject !== true) return [];
  try {
    const warnings: string[] = [];
    const paths: string[] = [];
    if (options.drive !== false) {
      const drive = options.driveDir ?? deps.registry.driveDir(captain.threadId);
      if (drive === null) warnings.push("Drive folder not added: thread storage is not known yet");
      else paths.push(drive);
    }
    const projects = (await deps.bb.sdk.projects.list()) as ProjectWithSources[];
    const repoPaths = new Map<string, string>();
    for (const repo of captain.repos) {
      const checkout = await repoCheckout(deps, repo.bbProjectId, options.hostId, projects);
      if ("warning" in checkout) warnings.push(checkout.warning);
      else {
        paths.push(checkout.path);
        repoPaths.set(repo.bbProjectId, checkout.path);
      }
    }
    const added = await addFolders(deps, captain.homeProjectId, paths, options.source);
    warnings.push(...added.warnings);
    for (const [bbProjectId, path] of repoPaths) {
      if (added.listed.has(path)) deps.store.setRepoFolder(captain.threadId, bbProjectId, path);
    }
    return warnings;
  } catch (error) {
    return [`folders not synced: ${message(error)}`];
  }
}
