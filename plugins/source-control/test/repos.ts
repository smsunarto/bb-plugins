import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const BRANCH = "X";

export type Repos = {
  origin: string;
  plain: string;
  base: string;
  pushed: string;
  unpushed: string;
};

/** Git run as someone else would, such as an agent in a terminal: not one of the host's processes. */
export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

export function ref(cwd: string, name: string): string | null {
  try {
    return git(cwd, "rev-parse", "--verify", "--quiet", `${name}^{commit}`).trim();
  } catch {
    return null;
  }
}

async function commitFile(cwd: string, file: string, content: string, message: string) {
  await writeFile(join(cwd, file), content);
  git(cwd, "add", "--", file);
  git(cwd, "commit", "--quiet", "-m", message);
  return git(cwd, "rev-parse", "HEAD").trim();
}

export async function buildRepos(dir: string): Promise<Repos> {
  await mkdir(dir, { recursive: true });
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  const plain = join(dir, "plain");
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  await mkdir(seed);
  git(seed, "init", "--quiet", "--initial-branch=main", ".");
  await writeFile(join(seed, ".gitignore"), "build/\n");
  git(seed, "add", ".gitignore");
  const base = await commitFile(seed, "base.txt", "base\n", "chore: base");
  git(seed, "remote", "add", "origin", origin);
  git(seed, "push", "--quiet", "origin", "main");

  git(dir, "clone", "--quiet", origin, plain);
  git(plain, "switch", "--quiet", "-c", BRANCH);
  const pushed = await commitFile(plain, "one.txt", "one\n", "feat: one\n\nWith a body.");
  git(plain, "push", "--quiet", "-u", "origin", BRANCH);
  const unpushed = await commitFile(plain, "two.txt", "two\n", "feat: two");

  return { origin, plain, base, pushed, unpushed };
}
