/**
 * Whether a checkout is a fork, as the forge says, never from the shape of
 * its config: "clone the project, then add your fork" and "clone your fork,
 * then add the project" leave the same config, and only GitHub knows which
 * repository is the fork. A checkout is a fork when the GitHub repository of
 * one remote (`origin` first) has a parent, and that parent is the
 * repository of the remote the default branch tracks. When the forge cannot
 * say (another host, offline, no access), it is not one.
 */
import { execGh } from "../forge/exec-gh.ts";
import type { Exec } from "../forge/github.ts";
import { githubRepo, sameRepo, type Repo } from "../core/ids.ts";

/** A fork's parent: the upstream project, and its default branch. */
export type ForgeParent = { repo: Repo; defaultBranch: string };

/**
 * The forge's answer for a repository: its parent, null when it has none,
 * undefined when the forge could not say.
 */
export type ParentOf = (repo: Repo, signal: AbortSignal) => Promise<ForgeParent | null | undefined>;

/** `fork` is the remote whose repository is the fork of `upstream`'s; `defaultBranch` is the parent's. */
export type Fork = { fork: string; upstream: string; defaultBranch: string };

/** Asks GitHub with `gh`, signed in as its active account. */
export function ghParentOf(exec: Exec): ParentOf {
  return async (repo, signal) => {
    const result = await exec(
      [
        "api",
        `repos/${repo.owner}/${repo.name}`,
        "--jq",
        "[.fork, .parent.full_name, .parent.default_branch]",
      ],
      { signal },
    ).catch(() => null);
    if (!result || result.code !== 0 || result.failure) return undefined;
    let answer: unknown;
    try {
      answer = JSON.parse(result.stdout);
    } catch {
      return undefined;
    }
    if (!Array.isArray(answer)) return undefined;
    const [fork, parent, defaultBranch] = answer as unknown[];
    if (fork === false) return null;
    const [owner, name, ...rest] = typeof parent === "string" ? parent.split("/") : [];
    if (fork !== true || !owner || !name || rest.length > 0 || typeof defaultBranch !== "string")
      return undefined;
    return { repo: { owner, name }, defaultBranch };
  };
}

/** How long an unanswered question is not asked again, so tracks in a row while offline wait once. */
export const UNKNOWN_MS = 60_000;

/**
 * `inner`, remembering each repository's definite answer for the process's
 * life (a parent does not change) and an unanswered one for `UNKNOWN_MS`.
 */
export function cachedParentOf(inner: ParentOf, now: () => number = Date.now): ParentOf {
  const known = new Map<string, ForgeParent | null>();
  const unknown = new Map<string, number>();
  return async (repo, signal) => {
    const key = `${repo.owner}/${repo.name}`.toLowerCase();
    if (known.has(key)) return known.get(key);
    const at = unknown.get(key);
    if (at !== undefined && now() - at < UNKNOWN_MS) return undefined;
    const answer = await inner(repo, signal);
    if (answer === undefined) unknown.set(key, now());
    else {
      known.set(key, answer);
      unknown.delete(key);
    }
    return answer;
  };
}

/** The host's: `gh`, each answer kept. */
export const hostParentOf: ParentOf = cachedParentOf(ghParentOf(execGh));

/**
 * The remote that is a fork of `upstream`'s repository, from `remotes`
 * (name to URL), asking the forge about each other GitHub remote, `origin`
 * first; null when none is, or the forge cannot say.
 */
export async function findFork(
  remotes: ReadonlyMap<string, string>,
  upstream: string,
  parentOf: ParentOf,
  signal: AbortSignal,
): Promise<Fork | null> {
  const project = githubRepo(remotes.get(upstream) ?? null);
  if (!project) return null;
  const candidates = [...remotes.keys()]
    .filter((name) => name !== upstream)
    .sort((a, b) => Number(b === "origin") - Number(a === "origin"));
  for (const name of candidates) {
    const repo = githubRepo(remotes.get(name) ?? null);
    if (!repo || sameRepo(repo, project)) continue;
    const parent = await parentOf(repo, signal);
    if (parent && sameRepo(parent.repo, project))
      return { fork: name, upstream, defaultBranch: parent.defaultBranch };
  }
  return null;
}
