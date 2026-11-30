/**
 * Forks as GitHub sees them, without GitHub: a remote whose URL names a
 * GitHub repository while git fetches and pushes a local bare one
 * (`url.<path>.insteadOf`), and a forge that answers each repository's
 * parent from a table. A repository the table lacks is one the forge cannot
 * see, so no test reaches the real `gh`.
 */
import type { ForgeParent, ParentOf } from "../src/host/fork.ts";
import { git } from "./repos.ts";

/** Adds remote `name` to the checkout at `cwd`, named `github.com/<slug>` and backed by `bare`. */
export function githubRemote(cwd: string, name: string, slug: string, bare: string): void {
  const url = `https://github.com/${slug}.git`;
  git(cwd, "remote", "add", name, url);
  git(cwd, "config", `url.${bare}.insteadOf`, url);
}

/** `slug` to its parent (`owner/name` and default branch), or null for a repository with none. */
export type Parents = Record<string, { parent: string; defaultBranch: string } | null>;

/** A forge answering from `parents`, logging each repository it is asked about. */
export function stubForge(parents: Parents): ParentOf & { asked: string[] } {
  const asked: string[] = [];
  const parentOf = async (repo: { owner: string; name: string }) => {
    const slug = `${repo.owner}/${repo.name}`;
    asked.push(slug);
    if (!(slug in parents)) return undefined;
    const known = parents[slug];
    if (!known) return null;
    const [owner, name] = known.parent.split("/") as [string, string];
    return { repo: { owner, name }, defaultBranch: known.defaultBranch } satisfies ForgeParent;
  };
  return Object.assign(parentOf, { asked });
}
