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
import { readGitPatches, readGitWorkspace } from "./git-workspace.ts";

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

const commitFiles = (paths: string[]) =>
  act({ kind: "commit", branch: name, message: "selected files", paths });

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

test("a rejected landing publication keeps the branch and the target unchanged", async () => {
  await writeFile(join(remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await expect(land("feat: combined")).rejects.toThrow("did not leave refs/heads/main");
  expect(ref(remote, "main")).toBe(base);
  expect(await checkout()).toMatchObject({ branch: name, head: tip });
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
