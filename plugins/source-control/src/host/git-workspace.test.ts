/**
 * The plain-git provider on a linked worktree of a repository with a bare
 * origin. Ported from `plugins/gitbutler/src/host/git-workspace.test.ts`
 * (reads, patches, push, the target pull, and land).
 */
import { mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, test } from "vite-plus/test";
import type { VcsAction } from "../core/change.ts";
import { isolate } from "../../test/isolate.ts";
import { githubRemote, stubForge, type Parents } from "../../test/forge.ts";
import { git } from "../../test/repos.ts";
import { readCheckout, type Checkout } from "./checkout.ts";
import { runGitWrite } from "./git-actions.ts";
import { parseGitStatus, readGitPatches, readGitWorkspace } from "./git-workspace.ts";

const env = await isolate("source-control-git");
const signal = new AbortController().signal;
const name = "scott/isolated";
let scratch = "",
  main = "",
  isolated = "",
  remote = "",
  base = "",
  tip = "";

async function commit(path: string, file: string, content: string, message: string) {
  await writeFile(join(path, file), content);
  git(path, "add", "--", file);
  git(path, "commit", "--quiet", "-m", message);
  return git(path, "rev-parse", "HEAD").trim();
}
async function checkout(path = isolated): Promise<Checkout> {
  const found = await readCheckout(path, signal);
  if (!found) throw new Error(`${path} is not a checkout`);
  return found;
}
async function workspace(path = isolated) {
  return readGitWorkspace(await checkout(path), signal);
}
async function branch(path = isolated) {
  return (await workspace(path)).stacks[0]!.branches[0]!;
}
const ref = (path: string, revision: string) => git(path, "rev-parse", revision).trim();
const act = (action: VcsAction) => runGitWrite(isolated, action, signal);
const push = (force = false, acceptedLoss: string[] = []) =>
  act({ kind: "push", branch: name, force, acceptedLoss });
const land = (message: string | null) =>
  act({ kind: "land", branch: name, message, accepted: null });

beforeEach(async () => {
  scratch = join(env.root, `case-${Math.random().toString(36).slice(2)}`);
  main = join(scratch, "main");
  isolated = join(scratch, "external", "isolated");
  remote = join(scratch, "origin.git");
  await mkdir(main, { recursive: true });
  git(main, "init", "--quiet", "--bare", "--initial-branch=main", remote);
  git(main, "init", "--quiet", "--initial-branch=main", ".");
  base = await commit(main, "base.txt", "base\n", "chore: base");
  git(main, "remote", "add", "origin", remote);
  git(main, "push", "--quiet", "-u", "origin", "main");
  git(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git(main, "worktree", "add", "--quiet", "-b", name, isolated);
  await commit(isolated, "first.txt", "first\n", "feat: first\n\nFirst body.");
  tip = await commit(isolated, "second.txt", "second\n", "feat: second");
});

afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

afterAll(async () => {
  await env.cleanup();
});

test("a plain checkout reads as one stack of its branch, with its own commits, edits, and target", async () => {
  await writeFile(join(isolated, "base.txt"), "local edit\n");
  await writeFile(join(isolated, "new file\nname.txt"), "new\n");
  await writeFile(join(main, "main-only.txt"), "keep main dirty\n");
  const value = await workspace();
  expect(value).toMatchObject({
    provider: "git",
    path: isolated,
    commonDir: join(main, ".git"),
    checkedOut: name,
    github: null,
    uncommitted: [
      { path: "base.txt", kind: "modified" },
      { path: "new file\nname.txt", kind: "added" },
    ],
    moreUncommitted: 0,
    conflicted: [],
    target: {
      ref: "origin/main",
      head: base,
      behind: 0,
      base: { id: base, subject: "chore: base" },
    },
  });
  expect(value.stacks).toHaveLength(1);
  expect(value.stacks[0]).toMatchObject({ key: name });
  expect(value.stacks[0]!.branches[0]).toMatchObject({
    name,
    head: tip,
    remote: null,
    status: "unpushed",
    push: "push",
    ahead: 0,
    behind: 0,
    moreCommits: 0,
  });
  expect(value.stacks[0]!.branches[0]!.commits.map(({ subject }) => subject)).toEqual([
    "feat: second",
    "feat: first",
  ]);
  expect(await readFile(join(main, "main-only.txt"), "utf8")).toBe("keep main dirty\n");
});

test("plain patches include staged, unstaged, untracked and selected-commit changes", async () => {
  await writeFile(join(isolated, "first.txt"), "staged\n");
  git(isolated, "add", "first.txt");
  await writeFile(join(isolated, "first.txt"), "staged plus working\n");
  await writeFile(join(isolated, "new.txt"), "untracked contents\n");
  const patches = await readGitPatches(await checkout(), { kind: "uncommitted" }, signal);
  expect(patches.files.map(({ path, kind }) => ({ path, kind }))).toEqual([
    { path: "first.txt", kind: "modified" },
    { path: "new.txt", kind: "added" },
  ]);
  expect(patches.files[0]?.patch).toContain("+staged plus working");
  expect(patches.files[1]?.patch).toContain("+untracked contents");
  const shown = await readGitPatches(await checkout(), { kind: "commit", commitId: tip }, signal);
  expect(shown.files.map(({ path }) => path)).toEqual(["second.txt"]);
});

const commitFiles = (paths: string[]) =>
  act({ kind: "commit", branch: name, message: "selected files", paths });

test.each(["first\n", "local only\n"])(
  "committing git rm --cached leaves the working copy untracked (%j)",
  async (content) => {
    git(isolated, "rm", "--cached", "--", "first.txt");
    await writeFile(join(isolated, "first.txt"), content);
    const value = await workspace();
    expect(value.uncommitted).toEqual([{ path: "first.txt", kind: "deleted" }]);
    const patches = await readGitPatches(await checkout(), { kind: "uncommitted" }, signal);
    expect(patches.files.map(({ path, kind }) => ({ path, kind }))).toEqual(value.uncommitted);
    expect(await commitFiles(value.uncommitted.map((file) => file.path))).toEqual({
      status: "done",
    });
    expect(git(isolated, "ls-tree", "HEAD", "--", "first.txt")).toBe("");
    expect(git(isolated, "status", "--porcelain")).toBe("?? first.txt\n");
    expect(await readFile(join(isolated, "first.txt"), "utf8")).toBe(content);
    expect((await workspace()).uncommitted).toEqual([{ path: "first.txt", kind: "added" }]);
  },
);

test("committing a displayed rename and staged deletion includes the old names only", async () => {
  git(isolated, "mv", "first.txt", "new name\n*.txt");
  git(isolated, "rm", "--quiet", "second.txt");
  await writeFile(join(isolated, "base.txt"), "unrelated\n");
  git(isolated, "add", "base.txt");
  expect(await commitFiles(["new name\n*.txt", "second.txt"])).toEqual({ status: "done" });
  expect(git(isolated, "ls-tree", "--name-only", "-z", "HEAD")).toBe("base.txt\0new name\n*.txt\0");
  expect(git(isolated, "show", "HEAD:base.txt")).toBe("base\n");
  expect(git(isolated, "diff", "--cached", "--name-only")).toBe("base.txt\n");
});

test("a same-size edit made in the index timestamp tick stays visible to commit", async () => {
  git(isolated, "config", "core.trustctime", "false");
  git(isolated, "config", "core.checkStat", "minimal");
  const file = join(isolated, "first.txt");
  const stamp = 1711000000;
  await writeFile(file, "original\n");
  await utimes(file, stamp, stamp);
  git(isolated, "add", "first.txt");
  git(isolated, "commit", "-qm", "before");
  await utimes(join((await checkout()).gitDir, "index"), stamp, stamp);
  await writeFile(file, "reviewed\n");
  await utimes(file, stamp, stamp);
  expect((await workspace()).uncommitted).toContainEqual({ path: "first.txt", kind: "modified" });
  expect(await commitFiles(["first.txt"])).toEqual({ status: "done" });
  expect(git(isolated, "show", "HEAD:first.txt")).toBe("reviewed\n");
});

test("an index-only edit is visible and commits without overwriting the worktree", async () => {
  await writeFile(join(isolated, "first.txt"), "reviewed\n");
  git(isolated, "add", "first.txt");
  await writeFile(join(isolated, "first.txt"), "first\n");
  const { files } = await readGitPatches(await checkout(), { kind: "uncommitted" }, signal);
  expect(files.find((f) => f.path === "first.txt")?.patch).toContain("+reviewed");
  expect(await commitFiles(["first.txt"])).toEqual({ status: "done" });
  expect(git(isolated, "show", "HEAD:first.txt")).toBe("reviewed\n");
  expect(git(isolated, "show", ":first.txt")).toBe("reviewed\n");
  expect(await readFile(join(isolated, "first.txt"), "utf8")).toBe("first\n");
});

test("the selected index reflects formatting accepted by a commit hook", async () => {
  await writeFile(join(isolated, "first.txt"), "before formatting\n");
  await writeFile(join(isolated, "base.txt"), "unrelated\n");
  git(isolated, "add", "base.txt");
  const hooks = join(scratch, "hooks");
  await mkdir(hooks);
  await writeFile(
    join(hooks, "pre-commit"),
    "#!/bin/sh\nprintf 'formatted\\n' >first.txt\ngit add first.txt\n",
    { mode: 0o755 },
  );
  git(isolated, "config", "core.hooksPath", hooks);
  expect(await commitFiles(["first.txt"])).toEqual({ status: "done" });
  expect(git(isolated, "show", "HEAD:first.txt")).toBe("formatted\n");
  expect(git(isolated, "show", ":first.txt")).toBe("formatted\n");
  expect(git(isolated, "show", ":base.txt")).toBe("unrelated\n");
  expect(git(isolated, "diff", "--cached", "--name-only")).toBe("base.txt\n");
});

test.each([true, false])(
  "a selected deletion leaves its replacement directory alone (staged = %s)",
  async (staged) => {
    const file = join(isolated, "first.txt");
    await rm(file);
    await mkdir(file);
    await writeFile(join(file, "child.txt"), "later\n");
    if (staged) git(isolated, "add", "--all");
    expect(await commitFiles(["first.txt"])).toEqual({ status: "done" });
    expect(git(isolated, "ls-tree", "--name-only", "HEAD", "--", "first.txt")).toBe("");
    expect(git(isolated, "status", "--porcelain", "-uall")).toBe(
      (staged ? "A " : "??") + " first.txt/child.txt\n",
    );
  },
);

test("a staged child cannot replace an unselected file, but both can commit together", async () => {
  const file = join(isolated, "first.txt");
  await rm(file);
  await mkdir(file);
  await writeFile(join(file, "child.txt"), "child\n");
  git(isolated, "add", "--all");
  const staged = git(isolated, "ls-files", "--stage");
  await expect(commitFiles(["first.txt/child.txt"])).rejects.toThrow("Select both sides");
  expect(ref(isolated, "HEAD")).toBe(tip);
  expect(git(isolated, "ls-files", "--stage")).toBe(staged);
  expect(await commitFiles(["first.txt", "first.txt/child.txt"])).toEqual({ status: "done" });
  expect(git(isolated, "show", "HEAD:first.txt/child.txt")).toBe("child\n");
  expect(git(isolated, "status", "--porcelain")).toBe("");
});

test("a rejecting hook leaves the staged version, new files and worktree intact", async () => {
  await writeFile(join(isolated, "first.txt"), "reviewed\n");
  git(isolated, "add", "first.txt");
  await writeFile(join(isolated, "first.txt"), "working\n");
  await writeFile(join(isolated, "extra"), "new\n");
  const hooks = join(scratch, "hooks");
  await mkdir(hooks);
  await writeFile(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  git(isolated, "config", "core.hooksPath", hooks);
  const before = git(isolated, "status", "--porcelain=v1", "-z");
  await expect(commitFiles(["first.txt", "extra"])).rejects.toThrow();
  expect(ref(isolated, "HEAD")).toBe(tip);
  expect(git(isolated, "status", "--porcelain=v1", "-z")).toBe(before);
  expect(git(isolated, "show", ":first.txt")).toBe("reviewed\n");
  expect(await readFile(join(isolated, "first.txt"), "utf8")).toBe("working\n");
  git(isolated, "config", "--unset", "core.hooksPath");
  expect(await commitFiles(["first.txt", "extra"])).toEqual({ status: "done" });
  expect(git(isolated, "show", "HEAD:first.txt")).toBe("working\n");
});

test("a late selected edit conflicts but unrelated staging leaves the preview valid", async () => {
  const file = join(isolated, "first.txt");
  await writeFile(file, "reviewed\n");
  const seen = await workspace();
  const request = {
    kind: "commit",
    branch: name,
    message: "selected",
    paths: ["first.txt"],
  } satisfies VcsAction;
  const submit = (preview: typeof seen) =>
    runGitWrite(isolated, request, signal, undefined, { commitRevision: preview.commitRevision });
  await writeFile(file, "replaced\n");
  expect(await submit(seen)).toMatchObject({ status: "conflict" });
  expect(ref(isolated, "HEAD")).toBe(tip);
  expect(git(isolated, "show", ":first.txt")).toBe("first\n");
  const next = await workspace();
  await writeFile(join(isolated, "second.txt"), "unrelated\n");
  git(isolated, "add", "second.txt");
  expect(await submit(next)).toEqual({ status: "done" });
  expect(git(isolated, "show", "HEAD:first.txt")).toBe("replaced\n");
  expect(git(isolated, "diff", "--cached", "--name-only")).toBe("second.txt\n");
});

test("the initial commit can select just one untracked path", async () => {
  const repo = join(scratch, "virgin");
  git(main, "init", "--quiet", "--initial-branch=topic", repo);
  await writeFile(join(repo, "-new.txt"), "new\n");
  await writeFile(join(repo, "later"), "later\n");
  expect(
    await runGitWrite(
      repo,
      { kind: "commit", branch: "topic", message: "first", paths: ["-new.txt"] },
      signal,
    ),
  ).toEqual({ status: "done" });
  expect(git(repo, "ls-tree", "HEAD", "--name-only")).toBe("-new.txt\n");
  expect(git(repo, "status", "--short")).toBe("?? later\n");
});

test("an unborn branch and its staged and untracked patches remain readable", async () => {
  const unborn = join(scratch, "unborn");
  await mkdir(unborn);
  git(unborn, "init", "--quiet", "--initial-branch=fresh", ".");
  await writeFile(join(unborn, "staged.txt"), "staged\n");
  git(unborn, "add", "staged.txt");
  await writeFile(join(unborn, "untracked.txt"), "untracked\n");
  expect(await branch(unborn)).toMatchObject({
    name: "fresh",
    head: null,
    status: "empty",
    commits: [],
    push: "none",
  });
  const patches = await readGitPatches(await checkout(unborn), { kind: "uncommitted" }, signal);
  expect(patches.files.map(({ path }) => path)).toEqual(["staged.txt", "untracked.txt"]);
});

test("push publishes only the checked-out branch and sets its first upstream", async () => {
  expect(await push()).toEqual({ status: "done" });
  expect(ref(remote, `refs/heads/${name}`)).toBe(tip);
  expect(ref(remote, "main")).toBe(base);
  expect(await branch()).toMatchObject({
    status: "pushed",
    remote: { ref: `origin/${name}`, name },
    ahead: 0,
    behind: 0,
  });
  expect(ref(main, "HEAD")).toBe(base);
});

const upstreamOf = (path = isolated) =>
  git(path, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}").trim();

test("an upstream naming another branch is never the remote: the push publishes the local name and tracks it (BBP-198)", async () => {
  git(isolated, "push", "--quiet", "-u", "origin", `${name}:review-feature`);
  const published = ref(remote, "review-feature");
  const next = await commit(isolated, "third.txt", "third\n", "feat: third");
  expect(await branch()).toMatchObject({ remote: null, status: "unpushed", push: "push" });
  expect(await push()).toEqual({ status: "done" });
  expect(ref(remote, `refs/heads/${name}`)).toBe(next);
  expect(ref(remote, "review-feature")).toBe(published);
  expect(ref(remote, "main")).toBe(base);
  expect(upstreamOf()).toBe(`origin/${name}`);
  expect(await branch()).toMatchObject({
    remote: { ref: `origin/${name}`, name },
    status: "pushed",
  });
});

test("a triangular branch, upstream on one remote and its own push remote another, publishes to its push remote under its own name", async () => {
  await push();
  const third = await commit(isolated, "third.txt", "third\n", "feat: third");
  const fork = join(scratch, "fork.git");
  git(main, "init", "--bare", "--quiet", fork);
  git(main, "remote", "add", "fork", fork);
  git(main, "config", `branch.${name}.pushRemote`, "fork");
  expect(await branch()).toMatchObject({ remote: null, status: "unpushed", push: "push" });
  expect(await push()).toEqual({ status: "done" });
  expect(ref(fork, `refs/heads/${name}`)).toBe(third);
  expect(ref(remote, `refs/heads/${name}`)).not.toBe(third);
  // It still pulls from its upstream.
  expect(upstreamOf()).toBe(`origin/${name}`);
});

test("a branch cut from the default branch with its upstream set is unpushed, and pushes under its own name", async () => {
  // `git worktree add -b x path origin/main` records origin/main as x's upstream (BBP-198).
  git(isolated, "branch", "--quiet", `--set-upstream-to=origin/main`, name);
  expect(await branch()).toMatchObject({ name, remote: null, status: "unpushed", push: "push" });
  expect(await push()).toEqual({ status: "done" });
  expect(ref(remote, "main")).toBe(base);
  expect(ref(remote, `refs/heads/${name}`)).toBe(tip);
  expect(await branch()).toMatchObject({
    remote: { ref: `origin/${name}`, name },
    status: "pushed",
  });
  // The next push, bb's or anyone's `git push`, follows the branch's own name.
  expect(upstreamOf()).toBe(`origin/${name}`);
});

test("a branch cut from main, with main moved on, still never moves main", async () => {
  git(isolated, "branch", "--quiet", "--set-upstream-to=origin/main", name);
  const other = join(scratch, "other");
  git(scratch, "clone", "--quiet", remote, other);
  const moved = await commit(other, "other.txt", "other\n", "feat: other");
  git(other, "push", "--quiet", "origin", "main");
  expect(await push()).toEqual({ status: "done" });
  expect(ref(remote, "main")).toBe(moved);
  expect(ref(remote, `refs/heads/${name}`)).toBe(tip);
});

test("a fork's branch cut from upstream/main pushes to its own push remote, origin (BBP-198)", async () => {
  const upstream = join(scratch, "upstream.git");
  git(main, "init", "--bare", "--quiet", "--initial-branch=main", upstream);
  git(main, "remote", "add", "upstream", upstream);
  git(main, "push", "--quiet", "upstream", "main");
  git(main, "fetch", "--quiet", "upstream");
  git(main, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main");
  git(isolated, "branch", "--quiet", "--set-upstream-to=upstream/main", name);
  expect(await branch()).toMatchObject({ remote: null, status: "unpushed", push: "push" });
  expect(await push()).toEqual({ status: "done" });
  expect(ref(remote, `refs/heads/${name}`)).toBe(tip);
  expect(git(upstream, "for-each-ref", "--format=%(refname)").trim()).toBe("refs/heads/main");
  expect(ref(upstream, "main")).toBe(base);
  expect(upstreamOf()).toBe(`origin/${name}`);
});

test("the default branch pushes under its own name, a first push to an empty remote included (BBP-198)", async () => {
  const moved = await commit(main, "local.txt", "local\n", "feat: on main");
  const push = {
    kind: "push",
    branch: "main",
    force: false,
    acceptedLoss: [] as string[],
  } as const;
  expect(await runGitWrite(main, push, signal)).toEqual({ status: "done" });
  expect(ref(remote, "main")).toBe(moved);
  const empty = join(scratch, "empty.git");
  git(main, "init", "--bare", "--quiet", "--initial-branch=main", empty);
  git(main, "remote", "set-url", "origin", empty);
  git(main, "branch", "--quiet", "--unset-upstream", "main");
  expect(await runGitWrite(main, push, signal)).toEqual({ status: "done" });
  expect(ref(empty, "main")).toBe(moved);
  expect(upstreamOf(main)).toBe("origin/main");
});

/**
 * `main`'s remotes as GitHub repositories: `origin` is `originSlug` (the
 * bare `remote`), and `other` is `otherSlug`, a new bare repository with
 * main at `base`. Returns the other's bare repository.
 */
function githubRemotes(originSlug: string, other: string, otherSlug: string): string {
  const bare = join(scratch, `${other}.git`);
  git(main, "init", "--bare", "--quiet", "--initial-branch=main", bare);
  const url = `https://github.com/${originSlug}.git`;
  git(main, "remote", "set-url", "origin", url);
  git(main, "config", `url.${remote}.insteadOf`, url);
  githubRemote(main, other, otherSlug, bare);
  git(main, "push", "--quiet", other, "main");
  git(main, "fetch", "--quiet", other);
  return bare;
}

/** A fork, as GitHub has it: origin, me/app, is a fork of the project, project/app. */
const FORK: Parents = {
  "me/app": { parent: "project/app", defaultBranch: "main" },
  "project/app": null,
};
const pushMain: VcsAction = { kind: "push", branch: "main", force: false, acceptedLoss: [] };
const trackMain: VcsAction = { kind: "track", branch: "main" };
const onMain = (action: VcsAction, parents: Parents = FORK) =>
  runGitWrite(main, action, signal, stubForge(parents));
const pushRemoteOf = (branch: string) => {
  try {
    return git(main, "config", "--get", `branch.${branch}.pushRemote`).trim();
  } catch {
    return null;
  }
};

test("a fork's main, as GitHub says, pushes to the fork and keeps pulling from upstream/main (BBP-215)", async () => {
  const upstream = githubRemotes("me/app", "upstream", "project/app");
  git(main, "branch", "--quiet", "--set-upstream-to=upstream/main", "main");
  const one = await commit(main, "one.txt", "one\n", "feat: one");
  expect(await onMain(pushMain)).toEqual({ status: "done" });
  expect(ref(remote, "main")).toBe(one);
  expect(ref(upstream, "main")).toBe(base);
  expect(upstreamOf(main)).toBe("upstream/main");
  expect(pushRemoteOf("main")).toBe("origin");
  // The card reads without asking GitHub: the branch's own push remote is where it publishes.
  expect((await workspace(main)).stacks[0]!.branches[0]).toMatchObject({
    remote: { ref: "origin/main", name: "main" },
    status: "pushed",
  });
  const two = await commit(main, "two.txt", "two\n", "feat: two");
  expect((await workspace(main)).stacks[0]!.branches[0]).toMatchObject({ push: "push" });
  // A host restarted offline knows no fork, and still pushes where the config says.
  expect(await onMain(pushMain, {})).toEqual({ status: "done" });
  expect(ref(remote, "main")).toBe(two);
  expect(await onMain(trackMain)).toEqual({ status: "upToDate" });
  expect(ref(upstream, "main")).toBe(base);
});

test("Ship to main on a fork's main: the agent's own `git push` publishes to the fork, never upstream (BBP-215)", async () => {
  const upstream = githubRemotes("me/app", "upstream", "project/app");
  git(main, "branch", "--quiet", "--set-upstream-to=upstream/main", "main");
  const one = await commit(main, "one.txt", "one\n", "feat: one");
  expect(await onMain(trackMain)).toEqual({ status: "done" });
  expect(await onMain(trackMain)).toEqual({ status: "upToDate" });
  git(main, "push", "--quiet");
  expect(ref(remote, "main")).toBe(one);
  expect(ref(upstream, "main")).toBe(base);
  expect(upstreamOf(main)).toBe("upstream/main");
  expect(await onMain(pushMain)).toEqual({ status: "upToDate" });
});

test("a fork still on master, its origin/HEAD naming master, is a fork all the same (BBP-215)", async () => {
  const upstream = githubRemotes("me/app", "upstream", "project/app");
  git(main, "push", "--quiet", "origin", "main:master");
  git(main, "fetch", "--quiet", "origin");
  git(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/master");
  git(main, "branch", "--quiet", "--set-upstream-to=upstream/main", "main");
  const one = await commit(main, "one.txt", "one\n", "feat: one");
  expect(await onMain(pushMain)).toEqual({ status: "done" });
  expect(ref(remote, "main")).toBe(one);
  expect(ref(upstream, "main")).toBe(base);
});

test("a fork of a project whose default branch is develop publishes develop to the fork (BBP-215)", async () => {
  const upstream = githubRemotes("me/app", "upstream", "project/app");
  git(main, "push", "--quiet", "upstream", "main:develop");
  git(main, "fetch", "--quiet", "upstream");
  git(main, "switch", "--quiet", "--track", "upstream/develop");
  const one = await commit(main, "one.txt", "one\n", "feat: one");
  const develop: VcsAction = { kind: "push", branch: "develop", force: false, acceptedLoss: [] };
  const parents = { "me/app": { parent: "project/app", defaultBranch: "develop" } };
  expect(await runGitWrite(main, develop, signal, stubForge(parents))).toEqual({
    status: "done",
  });
  expect(ref(remote, "develop")).toBe(one);
  expect(ref(upstream, "develop")).toBe(base);
  expect(pushRemoteOf("develop")).toBe("origin");
});

test("the project cloned, then a fork added: main tracking fork/main pushes there and writes nothing (BBP-215)", async () => {
  const fork = githubRemotes("project/app", "fork", "me/app");
  git(main, "push", "--quiet", "-u", "fork", "main");
  const one = await commit(main, "one.txt", "one\n", "feat: one");
  expect(await onMain(pushMain)).toEqual({ status: "done" });
  expect(ref(fork, "main")).toBe(one);
  expect(ref(remote, "main")).toBe(base);
  expect(pushRemoteOf("main")).toBeNull();
  const two = await commit(main, "two.txt", "two\n", "feat: two");
  expect(await onMain(trackMain)).toEqual({ status: "upToDate" });
  git(main, "push", "--quiet");
  expect(ref(fork, "main")).toBe(two);
  expect(ref(remote, "main")).toBe(base);
});

test.each([
  ["GitHub cannot say", {}],
  [
    "origin's parent is another repository",
    { "me/app": { parent: "else/app", defaultBranch: "main" } },
  ],
  [
    "main is not the project's default branch",
    { "me/app": { parent: "project/app", defaultBranch: "trunk" } },
  ],
] satisfies [string, Parents][])(
  "not a fork's default branch when %s: main pushes as git would, writing nothing (BBP-215)",
  async (_case, parents) => {
    const upstream = githubRemotes("me/app", "upstream", "project/app");
    git(main, "branch", "--quiet", "--set-upstream-to=upstream/main", "main");
    const one = await commit(main, "one.txt", "one\n", "feat: one");
    expect(await onMain(trackMain, parents)).toEqual({ status: "upToDate" });
    expect(await onMain(pushMain, parents)).toEqual({ status: "done" });
    expect(ref(upstream, "main")).toBe(one);
    expect(ref(remote, "main")).toBe(base);
    expect(pushRemoteOf("main")).toBeNull();
  },
);

test.each([
  ["Push", pushMain],
  ["track, then the agent's own `git push`", trackMain],
] as const)(
  "the project cloned as origin, a contributor's fork added: %s keeps main on the project and writes nothing (BBP-215)",
  async (_case, action) => {
    const alice = githubRemotes("project/app", "alice", "alice/app");
    git(main, "branch", "--quiet", "--set-upstream-to=origin/main", "main");
    const one = await commit(main, "one.txt", "one\n", "feat: one");
    const forge = stubForge({
      "project/app": null,
      "alice/app": { parent: "project/app", defaultBranch: "main" },
    });
    await runGitWrite(main, action, signal, forge);
    if (action.kind === "track") git(main, "push", "--quiet");
    expect(ref(remote, "main")).toBe(one);
    expect(ref(alice, "main")).toBe(base);
    expect(pushRemoteOf("main")).toBeNull();
    // Only origin is ever asked about, and here the branch tracks origin itself.
    expect(forge.asked).toEqual([]);
  },
);

test("a fork whose origin GitHub cannot say about is never sent to another fork it can (BBP-215)", async () => {
  const upstream = githubRemotes("me/app", "upstream", "project/app");
  const bob = join(scratch, "bob.git");
  git(main, "init", "--bare", "--quiet", "--initial-branch=main", bob);
  githubRemote(main, "bob", "bob/app", bob);
  git(main, "branch", "--quiet", "--set-upstream-to=upstream/main", "main");
  const one = await commit(main, "one.txt", "one\n", "feat: one");
  const forge = stubForge({ "bob/app": { parent: "project/app", defaultBranch: "main" } });
  expect(await runGitWrite(main, pushMain, signal, forge)).toEqual({ status: "done" });
  // As on base: the push follows main's upstream, and nothing is written.
  expect(ref(upstream, "main")).toBe(one);
  expect(ref(remote, "main")).toBe(base);
  expect(() => ref(bob, "main")).toThrow();
  expect(pushRemoteOf("main")).toBeNull();
  expect(forge.asked).toEqual(["me/app"]);
});

test("a fork set up with remote.pushDefault=origin pushes main to the fork (BBP-215)", async () => {
  const upstream = githubRemotes("me/app", "upstream", "project/app");
  git(main, "branch", "--quiet", "--set-upstream-to=upstream/main", "main");
  git(main, "config", "remote.pushDefault", "origin");
  const one = await commit(main, "one.txt", "one\n", "feat: one");
  expect((await workspace(main)).stacks[0]!.branches[0]).toMatchObject({ push: "push" });
  const forge = stubForge({});
  expect(await runGitWrite(main, pushMain, signal, forge)).toEqual({ status: "done" });
  expect(ref(remote, "main")).toBe(one);
  expect(ref(upstream, "main")).toBe(base);
  expect(upstreamOf(main)).toBe("upstream/main");
  expect(pushRemoteOf("main")).toBeNull();
  // The config says where it publishes: GitHub is not asked.
  expect(forge.asked).toEqual([]);
});

test("Push repairs an own-name upstream that names no remote (BBP-215)", async () => {
  git(main, "config", `branch.${name}.merge`, `refs/heads/${name}`);
  expect(await push()).toEqual({ status: "done" });
  expect(ref(remote, `refs/heads/${name}`)).toBe(tip);
  expect(git(main, "config", "--get", `branch.${name}.remote`).trim()).toBe("origin");
  expect(upstreamOf()).toBe(`origin/${name}`);
});

test("a fork branch cut from upstream/main is tracked onto origin under its own name (BBP-198)", async () => {
  git(main, "remote", "add", "upstream", join(scratch, "missing.git"));
  git(main, "config", `branch.${name}.remote`, "upstream");
  git(main, "config", `branch.${name}.merge`, "refs/heads/main");
  // Tracking writes config only: a head that moved since the card read it does not stop it.
  expect(await act({ kind: "track", branch: name })).toEqual({ status: "done" });
  expect(git(isolated, "config", "--get", `branch.${name}.remote`).trim()).toBe("origin");
  expect(git(isolated, "config", "--get", `branch.${name}.merge`).trim()).toBe(
    `refs/heads/${name}`,
  );
  expect(await act({ kind: "track", branch: name })).toEqual({ status: "upToDate" });
});

test("tracking a branch this checkout no longer has refuses and writes nothing (BBP-215)", async () => {
  git(main, "config", "branch.gone.merge", "refs/heads/main");
  await expect(act({ kind: "track", branch: "gone" })).rejects.toThrow(
    "gone is no longer in this checkout.",
  );
  expect(git(main, "config", "--get", "branch.gone.merge").trim()).toBe("refs/heads/main");
});

test("a branch with no upstream is left untracked until its first push", async () => {
  expect(await act({ kind: "track", branch: name })).toEqual({ status: "upToDate" });
  expect(() => upstreamOf()).toThrow();
});

test("Rename leaves the old remote branch and its pull request alone: the next push publishes the new name (BBP-198)", async () => {
  await push();
  const published = ref(remote, `refs/heads/${name}`);
  expect(await act({ kind: "rename", branch: name, name: "scott/renamed" })).toEqual({
    status: "done",
  });
  expect(() => upstreamOf()).toThrow();
  const next = await commit(isolated, "third.txt", "third\n", "feat: third");
  const pushed = {
    kind: "push",
    branch: "scott/renamed",
    force: false,
    acceptedLoss: [] as string[],
  } as const;
  expect(await runGitWrite(isolated, pushed, signal)).toEqual({ status: "done" });
  expect(ref(remote, "refs/heads/scott/renamed")).toBe(next);
  expect(ref(remote, `refs/heads/${name}`)).toBe(published);
  expect(upstreamOf()).toBe("origin/scott/renamed");
});

test("with a single-branch fetch refspec, Push still records the branch's own upstream (BBP-198)", async () => {
  git(main, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
  git(isolated, "branch", "--quiet", "--set-upstream-to=origin/main", name);
  expect(await push()).toEqual({ status: "done" });
  expect(ref(remote, `refs/heads/${name}`)).toBe(tip);
  expect(ref(remote, "main")).toBe(base);
  expect(git(isolated, "config", "--get", `branch.${name}.merge`).trim()).toBe(
    `refs/heads/${name}`,
  );
  expect(git(isolated, "config", "--get", `branch.${name}.remote`).trim()).toBe("origin");
});

test("a force push asks about the upstream commits it would delete, then publishes the read tip", async () => {
  await push();
  const elsewhere = join(scratch, "force-contributor");
  git(main, "worktree", "add", "--quiet", "-b", "contributor", elsewhere, tip);
  const upstream = await commit(elsewhere, "remote.txt", "remote\n", "feat: remote");
  git(elsewhere, "push", "--quiet", "origin", `HEAD:${name}`);
  const local = await commit(isolated, "local.txt", "local\n", "feat: local");
  await expect(push(false)).rejects.toThrow("The remote branch diverged");
  expect(await push(true)).toEqual({ status: "confirm", risk: null, loss: [upstream] });
  expect(ref(remote, name)).toBe(upstream);
  expect(await push(true, [upstream])).toEqual({ status: "done" });
  expect(ref(remote, name)).toBe(local);
});

test("pull asks before rebasing a diverged branch onto the target, then rebases only this checkout", async () => {
  const target = await commit(main, "incoming.txt", "incoming\n", "feat: incoming");
  git(main, "push", "--quiet", "origin", "main");
  await writeFile(join(main, "sentinel.txt"), "untouched main work\n");
  expect(await act({ kind: "pull", accepted: null })).toEqual({
    status: "confirm",
    risk: { conflicted: [name], overlapsUncommitted: false },
    loss: null,
  });
  expect(
    await act({ kind: "pull", accepted: { conflicted: [name], overlapsUncommitted: false } }),
  ).toEqual({ status: "done" });
  const value = await workspace();
  expect(value.target?.base?.id).toBe(target);
  expect(value.stacks[0]!.branches[0]!.commits.map(({ subject }) => subject)).toEqual([
    "feat: second",
    "feat: first",
  ]);
  expect(await readFile(join(main, "sentinel.txt"), "utf8")).toBe("untouched main work\n");
  expect(ref(main, "HEAD")).toBe(target);
  expect(await act({ kind: "pull", accepted: null })).toEqual({ status: "upToDate" });
});

test("writes that rewrite the checkout refuse uncommitted changes without changing refs or files", async () => {
  await writeFile(join(isolated, "first.txt"), "preserve dirty work\n");
  await expect(land("feat: combined")).rejects.toThrow("uncommitted changes");
  await expect(act({ kind: "pull", accepted: null })).rejects.toThrow("uncommitted changes");
  expect(await checkout()).toMatchObject({ branch: name, head: tip });
  expect(await readFile(join(isolated, "first.txt"), "utf8")).toBe("preserve dirty work\n");
  expect(ref(remote, "main")).toBe(base);
});

test("squash-land publishes one commit parented to the target, without moving main", async () => {
  await writeFile(join(main, "sentinel.txt"), "keep main\n");
  expect(await land("feat: isolated work\n\nSquashed body.")).toEqual({ status: "done" });
  const landed = ref(remote, "main");
  expect(git(remote, "show", "-s", "--format=%B", landed).trim()).toBe(
    "feat: isolated work\n\nSquashed body.",
  );
  expect(ref(remote, `${landed}^`)).toBe(base);
  expect(git(remote, "rev-list", "--count", `${base}..main`).trim()).toBe("1");
  // The landed branch is gone and the checkout sits on what landed.
  expect(await checkout()).toMatchObject({ branch: null, head: landed });
  expect(ref(main, "HEAD")).toBe(base);
  expect(await readFile(join(main, "sentinel.txt"), "utf8")).toBe("keep main\n");
});

test("a single-commit land onto a moved target keeps the original author and message", async () => {
  git(isolated, "reset", "--quiet", "--hard", base);
  await writeFile(join(isolated, "contributed.txt"), "original contribution\n");
  git(isolated, "add", "contributed.txt");
  git(
    isolated,
    "commit",
    "--quiet",
    "--author=Original Contributor <contributor@example.com>",
    "--date=2001-02-03T04:05:06+05:30",
    "-m",
    "feat: contributed work\n\nOriginal body.",
  );
  const target = await commit(main, "incoming.txt", "incoming\n", "feat: incoming");
  git(main, "push", "--quiet", "origin", "main");
  await expect(land("explicit changed message")).rejects.toThrow("confirm its commit message");
  expect(ref(remote, "main")).toBe(target);
  expect(await land(null)).toEqual({ status: "done" });
  const landed = ref(remote, "main");
  expect(ref(remote, `${landed}^`)).toBe(target);
  expect(git(remote, "show", "-s", "--format=%an%x00%ae%x00%aI", landed).trim()).toBe(
    ["Original Contributor", "contributor@example.com", "2001-02-03T04:05:06+05:30"].join("\0"),
  );
  expect(git(remote, "show", "-s", "--format=%B", landed).trimEnd()).toBe(
    "feat: contributed work\n\nOriginal body.",
  );
});

test("land refuses a conflicting target without publishing or changing the checkout", async () => {
  tip = await commit(isolated, "base.txt", "isolated change\n", "feat: isolated base");
  const target = await commit(main, "base.txt", "main change\n", "feat: main base");
  git(main, "push", "--quiet", "origin", "main");
  await expect(land("feat: combined")).rejects.toThrow("conflicts with its target");
  expect(ref(remote, "main")).toBe(target);
  expect(ref(isolated, "HEAD")).toBe(tip);
  expect(await readFile(join(isolated, "base.txt"), "utf8")).toBe("isolated change\n");
});

test("a rejected landing publication keeps the branch and the target unchanged", async () => {
  await writeFile(join(remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await expect(land("feat: combined")).rejects.toThrow("did not leave refs/heads/main");
  expect(ref(remote, "main")).toBe(base);
  expect(await checkout()).toMatchObject({ branch: name, head: tip });
});

test("a branch the target already has as one squash is up to date, and lands nothing", async () => {
  git(main, "merge", "--quiet", "--squash", name);
  git(main, "commit", "--quiet", "-m", "feat: already landed");
  git(main, "push", "--quiet", "origin", "main");
  const landed = ref(remote, "main");
  expect(await land("feat: combined")).toEqual({ status: "upToDate" });
  expect(ref(remote, "main")).toBe(landed);
  expect(await checkout()).toMatchObject({ branch: name, head: tip });
});

test("a write naming another branch than the one checked out is refused", async () => {
  await expect(
    act({ kind: "push", branch: "scott/other", force: false, acceptedLoss: [] }),
  ).rejects.toThrow("scott/other is no longer checked out here.");
});

test("a staged removal owns a path even if the untracked record arrives first", () => {
  const status = parseGitStatus(["? a", "1 D. N... 100644 000000 000000 a 0 a", ""].join("\0"));
  expect(status.changes).toEqual([{ path: "a", kind: "deleted" }]);
  expect(status.untracked).toEqual([]);
  expect(status.entries.get("a")?.working).toBe(false);
});

test("status parsing keeps rename destinations and unmerged paths", () => {
  const status = parseGitStatus(
    "2 R. N... 100644 100644 100644 a b R100 new name\0old name\0" +
      "u UU N... 100644 100644 100644 100644 a b c conflict.txt\0? new\nfile\0" +
      "1 .M N... 100644 100644 100644 a a  two spaces  and trailing \0",
  );
  expect(status.changes).toEqual([
    { path: "new name", kind: "renamed" },
    { path: "conflict.txt", kind: "modified" },
    { path: "new\nfile", kind: "added" },
    { path: " two spaces  and trailing ", kind: "modified" },
  ]);
  expect(status.conflicts).toEqual(["conflict.txt"]);
  expect(status.untracked).toEqual(["new\nfile"]);
  expect(status.entries.get("new name")?.previous).toBe("old name");
});

test("legacy metadata and push settings cannot redirect or block worktree writes", async () => {
  const storage = join(main, ".git", "gitbutler");
  await mkdir(storage, { recursive: true });
  await writeFile(join(storage, "virtual_branches.toml"), "invalid metadata");
  git(main, "config", "gitbutler.project.pushremote", "unconfigured");
  git(main, "switch", "-c", "gitbutler/workspace");
  expect(await push()).toEqual({ status: "done" });
  expect(ref(remote, `refs/heads/${name}`)).toBe(tip);
});

test("readCheckout surfaces bad .git/config errors instead of reporting not-git, and supports a single non-origin GitHub remote", async () => {
  const solo = join(scratch, "solo-gh");
  await mkdir(solo);
  git(solo, "init", "--quiet", "--initial-branch=main", ".");
  await commit(solo, "a.txt", "a\n", "init");
  git(solo, "remote", "add", "gh", "https://github.com/acme/solo.git");
  const co = await readCheckout(solo, signal);
  expect(co?.remotes.single).toBe("https://github.com/acme/solo.git");
  const ws = await readGitWorkspace(co!, signal);
  expect(ws.github).toEqual({ repo: { owner: "acme", name: "solo" }, headOwner: "acme" });

  // Corrupt .git/config must throw CommandFailedError instead of silently returning null.
  await writeFile(join(solo, ".git", "config"), "[broken\n");
  await expect(readCheckout(solo, signal)).rejects.toThrow();
});

test("readGitWorkspace falls back to origin/main when origin/HEAD is unset", async () => {
  git(main, "symbolic-ref", "-d", "refs/remotes/origin/HEAD");
  const value = await workspace();
  expect(value.target).toMatchObject({ ref: "origin/main", head: base });
});

test("readGitPatches handles bracket filenames and skips non-regular untracked files safely", async () => {
  const { symlink } = await import("node:fs/promises");
  await writeFile(join(isolated, "[id].tsx"), "initial\n");
  git(isolated, "--literal-pathspecs", "add", "[id].tsx");
  git(isolated, "commit", "--quiet", "-m", "add bracket file");
  await writeFile(join(isolated, "[id].tsx"), "updated\n");
  await symlink(join(isolated, "does-not-exist"), join(isolated, "dangling-link"));
  const patches = await readGitPatches(await checkout(), { kind: "uncommitted" }, signal);
  expect(patches.files.map((f) => f.path)).toEqual(["[id].tsx"]);
  expect(patches.files[0]!.patch).toContain("+updated");
});

test("single-branch clone pushes cleanly even when remote tip commit was not fetched by default", async () => {
  // First publish the branch from isolated so remote has refs/heads/<name>.
  await push();
  // Clone with --single-branch on main so `git fetch origin` only fetches main.
  const single = join(scratch, "single-clone");
  git(scratch, "clone", "--quiet", "--single-branch", "--branch", "main", remote, single);
  git(single, "fetch", "--quiet", "origin", `refs/heads/${name}:refs/heads/${name}`);
  git(single, "switch", "--quiet", name);
  const next = await commit(single, "extra.txt", "extra\n", "feat: extra");
  // Add a second commit on remote from isolated so single-clone does NOT have remote's new tip locally.
  const remoteOnly = await commit(isolated, "remote-only.txt", "r\n", "feat: remote");
  git(isolated, "push", "--quiet", "origin", name);
  // Force push from single-clone must fetch remote's tip before checking ancestry and ask for confirmation.
  const res = await runGitWrite(
    single,
    { kind: "push", branch: name, force: true, acceptedLoss: [] },
    signal,
  );
  expect(res).toEqual({ status: "confirm", risk: null, loss: [remoteOnly] });
  const forced = await runGitWrite(
    single,
    { kind: "push", branch: name, force: true, acceptedLoss: [remoteOnly] },
    signal,
  );
  expect(forced).toEqual({ status: "done" });
  expect(ref(remote, `refs/heads/${name}`)).toBe(next);
});

test("readGitWorkspace infers linear stacked branches in a linked worktree with non-cumulative commits and per-branch remotes", async () => {
  const stackWt = join(scratch, "external", "stack-wt");
  git(main, "worktree", "add", "--quiet", "-b", "scott/s1", stackWt, "main");
  const s1a = await commit(stackWt, "s1a.txt", "1a\n", "feat: s1a");
  const s1b = await commit(stackWt, "s1b.txt", "1b\n", "feat: s1b");
  git(stackWt, "push", "--quiet", "-u", "origin", "scott/s1");

  git(stackWt, "switch", "--quiet", "-c", "scott/s2");
  const s2a = await commit(stackWt, "s2a.txt", "2a\n", "feat: s2a");
  git(stackWt, "push", "--quiet", "-u", "origin", "scott/s2");
  const s2b = await commit(stackWt, "s2b.txt", "2b\n", "feat: s2b");

  git(stackWt, "switch", "--quiet", "-c", "scott/s3");
  const s3a = await commit(stackWt, "s3a.txt", "3a\n", "feat: s3a");

  const ws = await workspace(stackWt);
  expect(ws.checkedOut).toBe("scott/s3");
  expect(ws.stacks).toHaveLength(1);
  expect(ws.stacks[0]!.key).toBe("scott/s1");
  expect(ws.stacks[0]!.branches.map((entry) => entry.name)).toEqual([
    "scott/s3",
    "scott/s2",
    "scott/s1",
  ]);
  const [top, mid, bot] = ws.stacks[0]!.branches;
  expect(top).toMatchObject({
    name: "scott/s3",
    head: s3a,
    remote: null,
    status: "unpushed",
    push: "push",
  });
  expect(top!.commits.map((c) => c.id)).toEqual([s3a]);
  expect(mid).toMatchObject({
    name: "scott/s2",
    head: s2b,
    remote: { ref: "origin/scott/s2", name: "scott/s2" },
    status: "ahead",
    push: "push",
    ahead: 1,
    behind: 0,
  });
  expect(mid!.commits.map((c) => c.id)).toEqual([s2b, s2a]);
  expect(bot).toMatchObject({
    name: "scott/s1",
    head: s1b,
    remote: { ref: "origin/scott/s1", name: "scott/s1" },
    status: "pushed",
    push: "none",
    ahead: 0,
    behind: 0,
  });
  expect(bot!.commits.map((c) => c.id)).toEqual([s1b, s1a]);
});

test("co-located refs: empty review worktree exposes pushed tip underneath without letting unpushed siblings or backups steal commits", async () => {
  const buildWt = join(scratch, "external", "build-wt");
  git(main, "worktree", "add", "--quiet", "-b", "scott/layer-1", buildWt, "main");
  const c1 = await commit(buildWt, "l1.txt", "1\n", "feat: layer 1");
  git(buildWt, "push", "--quiet", "-u", "origin", "scott/layer-1");
  git(buildWt, "switch", "--quiet", "-c", "scott/layer-2");
  const c2 = await commit(buildWt, "l2.txt", "2\n", "feat: layer 2");
  git(buildWt, "push", "--quiet", "-u", "origin", "scott/layer-2");
  // Detach buildWt so layer-2 is parked (not checked out anywhere), matching GitButler's parked stack tips.
  git(buildWt, "switch", "--quiet", "--detach", base);

  // Two unpushed worktrees pointing at layer-2's pushed tip (the world-engine scott-cardinal-stack-review + world-engine9 case).
  const reviewWt = join(scratch, "external", "review-wt");
  const siblingWt = join(scratch, "external", "sibling-wt");
  git(main, "worktree", "add", "--quiet", "-b", "scott/review", reviewWt, c2);
  git(main, "worktree", "add", "--quiet", "-b", "scott/sibling", siblingWt, c2);

  const reviewWs = await workspace(reviewWt);
  expect(reviewWs.stacks[0]!.key).toBe("scott/layer-1");
  expect(
    reviewWs.stacks[0]!.branches.map((entry) => ({
      name: entry.name,
      commits: entry.commits.map((c) => c.id),
      status: entry.status,
      push: entry.push,
    })),
  ).toEqual([
    { name: "scott/review", commits: [], status: "empty", push: "none" },
    { name: "scott/layer-2", commits: [c2], status: "pushed", push: "none" },
    { name: "scott/layer-1", commits: [c1], status: "pushed", push: "none" },
  ]);

  const siblingWs = await workspace(siblingWt);
  expect(siblingWs.stacks[0]!.branches.map((entry) => entry.name)).toEqual([
    "scott/sibling",
    "scott/layer-2",
    "scott/layer-1",
  ]);

  // An unpushed backup branch at an unpushed HEAD must not steal the checked-out branch's commits.
  const c3 = await commit(reviewWt, "l3.txt", "3\n", "feat: review commit");
  git(reviewWt, "branch", "scott/backup", c3);
  const afterCommit = await workspace(reviewWt);
  expect(afterCommit.stacks[0]!.branches.map((entry) => entry.name)).toEqual([
    "scott/review",
    "scott/layer-2",
    "scott/layer-1",
  ]);
  expect(afterCommit.stacks[0]!.branches[0]!.commits.map((c) => c.id)).toEqual([c3]);
  expect(afterCommit.stacks[0]!.branches[0]!.status).toBe("unpushed");
  git(reviewWt, "branch", "-D", "scott/backup");

  // Interior co-located tie-break: published wins over alphabetically earlier unpushed; parked wins over checked out elsewhere.
  git(reviewWt, "branch", "scott/aaa-unpushed", c1);
  git(reviewWt, "branch", "scott/zzz-parked", c1);
  const tiedWithPublished = await workspace(reviewWt);
  expect(tiedWithPublished.stacks[0]!.branches.at(-1)!.name).toBe("scott/layer-1");

  // Unpushed interior tie-break: parked beats checked-out-elsewhere even when alphabetically later.
  const cMid = await commit(reviewWt, "mid.txt", "mid\n", "feat: mid");
  const cTop = await commit(reviewWt, "top.txt", "top\n", "feat: top");
  const otherWt = join(scratch, "external", "other-wt");
  git(main, "worktree", "add", "--quiet", "-b", "scott/aaa-checked-out", otherWt, cMid);
  git(reviewWt, "branch", "scott/zzz-parked-mid", cMid);
  const tiedUnpushed = await workspace(reviewWt);
  expect(tiedUnpushed.stacks[0]!.branches.map((entry) => entry.name)).toEqual([
    "scott/review",
    "scott/zzz-parked-mid",
    "scott/layer-2",
    "scott/layer-1",
  ]);
  expect(tiedUnpushed.stacks[0]!.branches[0]!.commits.map((c) => c.id)).toEqual([cTop]);
});

test("stack inference ignores merge-base refs, non-heads refs, and gitbutler/* refs, and falls back when target is missing", async () => {
  const stackWt = join(scratch, "external", "exclude-wt");
  git(main, "worktree", "add", "--quiet", "-b", "scott/feature", stackWt, "main");
  const c1 = await commit(stackWt, "f1.txt", "1\n", "feat: one");
  await commit(stackWt, "f2.txt", "2\n", "feat: two");
  // Refs that must never appear as stack branches.
  git(stackWt, "branch", "scott/at-base", base);
  git(stackWt, "update-ref", "refs/scratch/ignored", c1);
  git(stackWt, "branch", "gitbutler/workspace", c1);

  const ws = await workspace(stackWt);
  expect(ws.stacks[0]!.branches.map((entry) => entry.name)).toEqual(["scott/feature"]);

  // Without a remote target (base === null), falls back cleanly to a single-branch stack.
  const solo = join(scratch, "no-remote");
  await mkdir(solo);
  git(solo, "init", "--quiet", "--initial-branch=main", ".");
  await commit(solo, "a.txt", "a\n", "init");
  git(solo, "switch", "--quiet", "-c", "scott/b1");
  await commit(solo, "b1.txt", "1\n", "feat: b1");
  git(solo, "switch", "--quiet", "-c", "scott/b2");
  await commit(solo, "b2.txt", "2\n", "feat: b2");
  const soloWs = await workspace(solo);
  expect(soloWs.target).toBeNull();
  expect(soloWs.stacks[0]!.branches.map((entry) => entry.name)).toEqual(["scott/b2"]);
});

test("lower branches in a stacked worktree can be pushed and force-pushed without moving HEAD, while lower branches checked out elsewhere are refused", async () => {
  const stackWt = join(scratch, "external", "push-stack");
  git(main, "worktree", "add", "--quiet", "-b", "scott/bot", stackWt, "main");
  const botHead = await commit(stackWt, "bot.txt", "bot\n", "feat: bot");
  git(stackWt, "switch", "--quiet", "-c", "scott/top");
  const topHead = await commit(stackWt, "top.txt", "top\n", "feat: top");
  await writeFile(join(stackWt, "dirty.txt"), "keep dirty\n");

  // Push lower branch scott/bot while scott/top is checked out with dirty files.
  const pushed = await runGitWrite(
    stackWt,
    { kind: "push", branch: "scott/bot", force: false, acceptedLoss: [] },
    signal,
  );
  expect(pushed).toEqual({ status: "done" });
  expect(ref(remote, "refs/heads/scott/bot")).toBe(botHead);
  expect(ref(stackWt, "HEAD")).toBe(topHead);
  expect(git(stackWt, "symbolic-ref", "--short", "HEAD").trim()).toBe("scott/top");
  expect(git(stackWt, "config", "--get", "branch.scott/bot.remote").trim()).toBe("origin");
  expect(git(stackWt, "config", "--get", "branch.scott/bot.merge").trim()).toBe(
    "refs/heads/scott/bot",
  );
  expect(await readFile(join(stackWt, "dirty.txt"), "utf8")).toBe("keep dirty\n");

  // Force push a diverged lower branch asks for loss confirmation first, then updates remote.
  const remoteOnlyWt = join(scratch, "external", "remote-only");
  git(main, "worktree", "add", "--quiet", "--detach", remoteOnlyWt, botHead);
  const remoteOnly = await commit(remoteOnlyWt, "ro.txt", "ro\n", "feat: remote only");
  git(remoteOnlyWt, "push", "--quiet", "origin", `${remoteOnly}:refs/heads/scott/bot`);
  git(main, "worktree", "remove", "--force", remoteOnlyWt);

  const confirm = await runGitWrite(
    stackWt,
    { kind: "push", branch: "scott/bot", force: true, acceptedLoss: [] },
    signal,
  );
  expect(confirm).toEqual({ status: "confirm", risk: null, loss: [remoteOnly] });
  const forced = await runGitWrite(
    stackWt,
    { kind: "push", branch: "scott/bot", force: true, acceptedLoss: [remoteOnly] },
    signal,
  );
  expect(forced).toEqual({ status: "done" });
  expect(ref(remote, "refs/heads/scott/bot")).toBe(botHead);

  // Lower branch checked out in another worktree is refused.
  const otherWt = join(scratch, "external", "other-checkout");
  git(main, "worktree", "add", "--quiet", otherWt, "scott/bot");
  await expect(
    runGitWrite(
      stackWt,
      { kind: "push", branch: "scott/bot", force: false, acceptedLoss: [] },
      signal,
    ),
  ).rejects.toThrow("also checked out in another worktree");
  git(main, "worktree", "remove", "--force", otherWt);
});

test("stacked worktrees refuse Pull, Land on stacked branches, and Rename/Delete on lower branches", async () => {
  const stackWt = join(scratch, "external", "guard-stack");
  git(main, "worktree", "add", "--quiet", "-b", "scott/bot", stackWt, "main");
  await commit(stackWt, "bot.txt", "bot\n", "feat: bot");
  git(stackWt, "switch", "--quiet", "-c", "scott/top");
  const topHead = await commit(stackWt, "top.txt", "top\n", "feat: top");

  await expect(runGitWrite(stackWt, { kind: "pull", accepted: null }, signal)).rejects.toThrow(
    "Pulling a stacked worktree with plain git would orphan its lower branches. Rebase the stack in order instead.",
  );

  await expect(
    runGitWrite(
      stackWt,
      { kind: "land", branch: "scott/top", message: null, accepted: null },
      signal,
    ),
  ).rejects.toThrow("has branches below it in this stack");

  await expect(
    runGitWrite(
      stackWt,
      { kind: "land", branch: "scott/bot", message: null, accepted: null },
      signal,
    ),
  ).rejects.toThrow("scott/bot is no longer checked out here.");

  await expect(
    runGitWrite(stackWt, { kind: "rename", branch: "scott/bot", name: "scott/bot2" }, signal),
  ).rejects.toThrow("scott/bot is no longer checked out here.");

  await expect(
    runGitWrite(stackWt, { kind: "delete", branch: "scott/bot", accepted: null }, signal),
  ).rejects.toThrow("scott/bot is no longer checked out here.");

  expect(ref(stackWt, "HEAD")).toBe(topHead);
});

test("a synthetic workspace is readable using Git but cannot be pushed or tracked", async () => {
  const branch = "gitbutler/workspace";
  git(isolated, "switch", "-c", branch);
  expect(await workspace()).toMatchObject({ provider: "git", checkedOut: branch });
  await expect(act({ kind: "push", branch, force: false, acceptedLoss: [] })).rejects.toThrow(
    "read-only",
  );
  await expect(act({ kind: "track", branch })).rejects.toThrow("read-only");
  expect(git(remote, "for-each-ref", "--format=%(refname)", `refs/heads/${branch}`)).toBe("");
});
