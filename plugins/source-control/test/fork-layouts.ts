/**
 * Fork checkouts for the BBP-215 tests, with every remote a local bare
 * repository behind a github.com URL (`githubRemote`): `origin` is the
 * fork, `upstream` is project/app, and `main` tracks `upstream/main`.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { githubRemote } from "./forge.ts";
import { git } from "./repos.ts";

async function seeded(root: string, name: string, branches: readonly string[]) {
  const dir = join(root, name);
  const up = join(dir, "up.git");
  const fork = join(dir, "fork.git");
  const seed = join(dir, "seed");
  await mkdir(seed, { recursive: true });
  git(dir, "init", "--bare", "--quiet", "--initial-branch=main", up);
  git(dir, "init", "--bare", "--quiet", "--initial-branch=main", fork);
  git(seed, "init", "--quiet", "--initial-branch=main", ".");
  await writeFile(join(seed, "base.txt"), "base\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "chore: base");
  git(seed, "push", "--quiet", up, "main");
  for (const branch of branches) git(seed, "push", "--quiet", fork, `main:${branch}`);
  return { dir, up, fork };
}

function addRemotes(checkout: string, slug: string, fork: string, up: string): void {
  git(checkout, "remote", "remove", "origin");
  githubRemote(checkout, "origin", slug, fork);
  githubRemote(checkout, "upstream", "project/app", up);
  git(checkout, "fetch", "--quiet", "origin");
  git(checkout, "fetch", "--quiet", "upstream");
  git(checkout, "branch", "--quiet", "--set-upstream-to=upstream/main", "main");
}

/** A plain fork checkout whose origin is github.com/`slug`, with main one commit ahead. */
export async function plainFork(root: string, name: string, slug = `me/${name}`) {
  const { dir, up, fork } = await seeded(root, name, ["main"]);
  const checkout = join(dir, "checkout");
  git(dir, "clone", "--quiet", fork, checkout);
  const base = git(checkout, "rev-parse", "HEAD").trim();
  addRemotes(checkout, slug, fork, up);
  git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await writeFile(join(checkout, "one.txt"), "one\n");
  git(checkout, "add", ".");
  git(checkout, "commit", "--quiet", "-m", "feat: one");
  return { up, fork, checkout, base, head: git(checkout, "rev-parse", "HEAD").trim() };
}
