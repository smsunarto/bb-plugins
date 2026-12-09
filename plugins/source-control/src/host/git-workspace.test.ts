/**
 * The plain-git provider on a linked worktree of a repository with a bare
 * origin. Ported from `plugins/gitbutler/src/host/git-workspace.test.ts`
 * (reads, patches, push, the target pull, and land).
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, test } from "vitest";
import type { VcsAction } from "../core/change.ts";
import { fakeBut } from "../../test/fake-but.ts";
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
let restore: (() => Promise<void>) | undefined;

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
  await restore?.();
  restore = undefined;
  await rm(scratch, { recursive: true, force: true });
});

afterAll(async () => {
  await env.cleanup();
});

test("a plain checkout reads as one stack of its branch, with its own commits, edits, and target", async () => {
  const log = join(scratch, "but.log");
  restore = await fakeBut(
    `printf '%s\\n' "$*" >> '${log}'; echo '{"error":"must_not_run"}'; exit 1`,
  );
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
  expect(value.stacks[0]).toMatchObject({ key: name, assigned: [] });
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
  expect(await readFile(log, "utf8").catch(() => "")).toBe("");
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

test("Ship it on a fork's main: the agent's own `git push` publishes to the fork, never upstream (BBP-215)", async () => {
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

test("a branch GitButler's metadata records is not changed from a plain checkout", async () => {
  const storage = join(main, ".git", "gitbutler");
  await mkdir(storage, { recursive: true });
  const metadata = (head: string) =>
    `[branches.abc]\nid = "abc"\nname = ""\n\n[[branches.abc.heads]]\nname = "${head}"\narchived = false\n`;
  await writeFile(join(storage, "virtual_branches.toml"), metadata(name));
  await expect(push()).rejects.toThrow("recorded in GitButler metadata");
  expect(git(remote, "for-each-ref", "--format=%(refname)", `refs/heads/${name}`).trim()).toBe("");
  // Before an agent pushes it, its upstream may still be pointed at its own name: config only.
  git(isolated, "branch", "--quiet", "--set-upstream-to=origin/main", name);
  expect(await act({ kind: "track", branch: name })).toEqual({ status: "done" });
  expect(git(isolated, "config", "--get", `branch.${name}.merge`).trim()).toBe(
    `refs/heads/${name}`,
  );
  expect(ref(isolated, name)).toBe(tip);
  // Another branch's record does not hold this one back.
  await writeFile(join(storage, "virtual_branches.toml"), metadata("scott/other"));
  expect(await push()).toEqual({ status: "done" });
  // A quoted name on a line of its own is not a record: only the parsed table counts.
  await writeFile(
    join(storage, "virtual_branches.toml"),
    `${metadata("scott/other")}notes = """\nname = "${name}"\n"""\n`,
  );
  expect(await push()).toEqual({ status: "upToDate" });
  // Metadata that does not parse refuses the write rather than guessing.
  await writeFile(join(storage, "virtual_branches.toml"), `[branches.abc\nname = "${name}"\n`);
  await expect(push()).rejects.toThrow("GitButler branch metadata is invalid");
});

test("a write naming another branch than the one checked out is refused", async () => {
  await expect(
    act({ kind: "push", branch: "scott/other", force: false, acceptedLoss: [] }),
  ).rejects.toThrow("scott/other is no longer checked out here.");
});

test("status parsing keeps rename destinations and unmerged paths", () => {
  expect(parseGitStatus("R  new name\0old name\0UU conflict.txt\0?? new\nfile\0")).toEqual({
    changes: [
      { path: "new name", kind: "renamed" },
      { path: "conflict.txt", kind: "modified" },
      { path: "new\nfile", kind: "added" },
    ],
    conflicts: ["conflict.txt"],
    untracked: ["new\nfile"],
  });
});

test("modern SQLite GitButler directory without virtual_branches.toml does not block plain worktree writes", async () => {
  const storage = join(main, ".git", "gitbutler");
  await mkdir(storage, { recursive: true });
  await writeFile(join(storage, "but.sqlite"), "sqlite");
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
