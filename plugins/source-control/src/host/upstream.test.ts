import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { isolate } from "../../test/isolate.ts";
import { git } from "../../test/repos.ts";
import { aheadBehindCommits, compareCommitSides, countSides } from "./upstream.ts";
import { clearGraphCache } from "./graph-cache.ts";

const env = await isolate("source-control-upstream");
const signal = new AbortController().signal;
let repository = "";

async function commitFile(name: string, text: string): Promise<string> {
  await writeFile(join(repository, name), text);
  git(repository, "add", "--all");
  git(repository, "commit", "--quiet", "-m", `change ${name}`);
  return git(repository, "rev-parse", "HEAD").trim();
}

beforeAll(async () => {
  repository = join(env.root, "repository");
  git(env.root, "init", "--quiet", "--initial-branch=main", repository);
  // `fork` lists before `origin`, so comparing with origin follows the setting, not luck.
  git(repository, "remote", "add", "fork", "https://example.com/fork.git");
  git(repository, "remote", "add", "origin", "https://example.com/origin.git");
  const base = await commitFile("base.txt", "base\n");

  // Behind: the remote went on from the local head, which has nothing new.
  const behindRemote = await commitFile("behind.txt", "from another machine\n");
  git(repository, "branch", "scott/behind", base);
  git(repository, "update-ref", "refs/remotes/origin/scott/behind", behindRemote);
  // A remote that lacks the branch's head entirely must not be the one compared.
  git(repository, "update-ref", "refs/remotes/fork/scott/behind", base);

  // Diverged: each side has a commit the other lacks.
  git(repository, "checkout", "--quiet", "-b", "scott/diverged", base);
  await commitFile("local.txt", "local\n");
  git(repository, "checkout", "--quiet", "--detach", base);
  git(
    repository,
    "update-ref",
    "refs/remotes/origin/scott/diverged",
    await commitFile("remote.txt", "x\n"),
  );

  // Rebased: the remote holds the old copy of the branch's one commit.
  git(repository, "checkout", "--quiet", "--detach", base);
  const old = await commitFile("feature.txt", "feature\n");
  git(repository, "update-ref", "refs/remotes/origin/scott/rebased", old);
  git(repository, "checkout", "--quiet", "--detach", base);
  await commitFile("main.txt", "main moved on\n");
  await writeFile(join(repository, "feature.txt"), "feature\n");
  git(repository, "add", "--all");
  git(repository, "commit", "--quiet", "-m", "change feature.txt");
  git(repository, "branch", "scott/rebased", "HEAD");

  // Tracks fork, where new work landed. origin holds only an old copy.
  git(repository, "branch", "scott/forked", "scott/rebased");
  git(repository, "config", "branch.scott/forked.remote", "fork");
  git(repository, "config", "branch.scott/forked.merge", "refs/heads/scott/forked");
  git(repository, "update-ref", "refs/remotes/origin/scott/forked", old);
  git(repository, "checkout", "--quiet", "scott/rebased");
  git(
    repository,
    "update-ref",
    "refs/remotes/fork/scott/forked",
    await commitFile("forked.txt", "landed on the fork\n"),
  );
  git(repository, "checkout", "--quiet", "main");
});

afterAll(async () => {
  await env.cleanup();
});

test("countSides counts each side of a cherry-marked comparison, equivalents aside", () => {
  expect(countSides("<a\n<b\n>c\n=d\n")).toEqual({ local: 2, remote: 1 });
});

test("compareCommitSides skips --cherry-mark when ahead===0 or behind===0 and caches immutable SHA pairs", async () => {
  clearGraphCache();
  const localBehind = git(repository, "rev-parse", "refs/heads/scott/behind").trim();
  const remoteBehind = git(repository, "rev-parse", "refs/remotes/origin/scott/behind").trim();
  const counts = await aheadBehindCommits(
    repository,
    join(repository, ".git"),
    localBehind,
    remoteBehind,
    signal,
  );
  expect(counts).toEqual([0, 1]);
  // With ahead === 0, compareCommitSides returns immediately without spawning git.
  expect(
    await compareCommitSides(
      "/nonexistent-cwd-proves-no-spawn",
      join(repository, ".git"),
      localBehind,
      remoteBehind,
      [0, 1],
      signal,
    ),
  ).toEqual({ local: 0, remote: 1 });
  expect(
    await compareCommitSides(
      "/nonexistent-cwd-proves-no-spawn",
      join(repository, ".git"),
      localBehind,
      remoteBehind,
      [3, 0],
      signal,
    ),
  ).toEqual({ local: 3, remote: 0 });
  // Cached SHA pair answers without running git again.
  expect(
    await aheadBehindCommits(
      "/nonexistent-cwd-proves-cache-hit",
      join(repository, ".git"),
      localBehind,
      remoteBehind,
      signal,
    ),
  ).toEqual([0, 1]);
});
