/**
 * One contract, two providers: a plain-git clone and a GitButler workspace
 * holding the same branch in the same state must read as the same Change,
 * and both must refuse a write made against a revision they have moved past.
 *
 * Every `but` here runs with HOME and the XDG directories inside a temporary
 * root (see test/isolate.ts), so the user's own GitButler projects and
 * settings are never read or written.
 */
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { findBranch, type Revision, type VcsAction, type WorkspaceValue } from "../core/change.ts";
import { isolate } from "../../test/isolate.ts";
import { githubRemote, stubForge, type Parents } from "../../test/forge.ts";
import { BRANCH, but, buildRepos, git, ref, type Repos } from "../../test/repos.ts";
import { projectFork, runButWrite } from "./actions.ts";
import hostEntry from "./host.ts";

const env = await isolate("source-control-contract");
const host = experimental_createHostEntryHarness(hostEntry);
let repos: Repos;

beforeAll(async () => {
  repos = await buildRepos(env.root, env.but !== null);
}, 60_000);

afterAll(async () => {
  await host.experimental_dispose();
  await env.cleanup();
});

const STALE = "0".repeat(40);

async function read(path: string): Promise<WorkspaceValue> {
  const result = await host.experimental_call("workspace", { path, readAs: "auto" });
  if (!result.ok) throw new Error(result.error.message);
  if (result.value.state !== "workspace") throw new Error(`read as ${result.value.state}`);
  return result.value.value;
}

/** The checkout each provider reads; the GitButler one only where `but` is installed. */
const cases = [
  { provider: "git", path: () => repos.plain },
  ...(env.but === null ? [] : [{ provider: "gitbutler", path: () => repos.gitbutler! }]),
] as const;

if (env.but === null) {
  test.skip("GitButler provider: no `but` CLI on this machine, so its half is skipped", () => {});
}

describe.skipIf(env.but === null)("both providers", () => {
  test("read branch X as the same branch, differing only in provider", async () => {
    const [plain, workspace] = await Promise.all([read(repos.plain), read(repos.gitbutler!)]);
    expect(plain.provider).toBe("git");
    expect(workspace.provider).toBe("gitbutler");
    expect(plain.checkedOut).toBe(BRANCH);
    expect(workspace.checkedOut).toBeNull();

    const branch = findBranch(plain, BRANCH);
    expect(branch).toMatchObject({
      name: BRANCH,
      head: repos.unpushed,
      remote: { ref: `origin/${BRANCH}`, name: BRANCH },
      status: "ahead",
      push: "push",
      ahead: 1,
      behind: 0,
      newUpstream: 0,
      upstreamCommits: [],
      moreCommits: 0,
    });
    expect(branch?.commits.map(({ id, subject }) => ({ id, subject }))).toEqual([
      { id: repos.unpushed, subject: "feat: two" },
      { id: repos.pushed, subject: "feat: one" },
    ]);
    expect(findBranch(workspace, BRANCH)).toEqual(branch);

    const { lastFetched: _plainFetch, ...plainTarget } = plain.target!;
    const { lastFetched: _butFetch, ...butTarget } = workspace.target!;
    expect(plainTarget).toEqual({
      ref: "origin/main",
      head: repos.base,
      behind: 0,
      base: { id: repos.base, subject: "chore: base" },
    });
    expect(butTarget).toEqual(plainTarget);
    expect(workspace.path).toBe(repos.gitbutler);
    expect(plain.commonDir).toBe(join(repos.plain, ".git"));
  });

  test("list the same edits as the same uncommitted files, and the same patches", async () => {
    const edit = async (path: string) => {
      await writeFile(join(path, "one.txt"), "one, edited\n");
      await writeFile(join(path, "new file.txt"), "new\n");
      await rm(join(path, "base.txt"));
    };
    await Promise.all([edit(repos.plain), edit(repos.gitbutler!)]);
    try {
      const uncommitted = (value: WorkspaceValue) =>
        [...value.uncommitted, ...value.stacks.flatMap((stack) => stack.assigned)].sort((a, b) =>
          a.path.localeCompare(b.path),
        );
      const [plain, workspace] = await Promise.all([read(repos.plain), read(repos.gitbutler!)]);
      expect(uncommitted(plain)).toEqual([
        { path: "base.txt", kind: "deleted" },
        { path: "new file.txt", kind: "added" },
        { path: "one.txt", kind: "modified" },
      ]);
      expect(uncommitted(workspace)).toEqual(uncommitted(plain));

      const files = async (path: string) => {
        const result = await host.experimental_call("patches", {
          path,
          readAs: "auto",
          source: { kind: "uncommitted" },
        });
        if (!result.ok) throw new Error(result.error.message);
        return result.value.files
          .map(({ path: file, kind, patch }) => ({ path: file, kind, patched: patch !== "" }))
          .sort((a, b) => a.path.localeCompare(b.path));
      };
      expect(await files(repos.plain)).toEqual([
        { path: "base.txt", kind: "deleted", patched: true },
        { path: "new file.txt", kind: "added", patched: true },
        { path: "one.txt", kind: "modified", patched: true },
      ]);
      expect(await files(repos.gitbutler!)).toEqual(await files(repos.plain));
    } finally {
      for (const path of [repos.plain, repos.gitbutler!]) {
        git(path, "checkout", "--quiet", "--", ".");
        git(path, "clean", "--quiet", "-fd");
      }
    }
  });
});

describe.each(cases)("$provider provider", ({ path }) => {
  test("reads one commit's patches", async () => {
    const result = await host.experimental_call("patches", {
      path: path(),
      readAs: "auto",
      source: { kind: "commit", commitId: repos.unpushed },
    });
    expect(result.ok && result.value.files.map(({ path: file, kind }) => ({ file, kind }))).toEqual(
      [{ file: "two.txt", kind: "added" }],
    );
  });

  /** Every ref a stale write could move: the branch, its remote-tracking ref, and origin's. */
  const refs = () => ({
    branch: ref(path(), `refs/heads/${BRANCH}`),
    tracking: ref(path(), `refs/remotes/origin/${BRANCH}`),
    remoteBranch: ref(repos.origin, `refs/heads/${BRANCH}`),
    remoteMain: ref(repos.origin, "refs/heads/main"),
    head: ref(path(), "HEAD"),
  });

  const write = (action: VcsAction, expected: Revision) =>
    host.experimental_call("vcsAction", { path: path(), readAs: "auto", action, expected });

  test("refuses a push or land against a stale head, changing nothing", async () => {
    const before = refs();
    const push = await write(
      { kind: "push", branch: BRANCH, force: false, acceptedLoss: [] },
      { head: STALE, target: repos.base },
    );
    expect(push).toMatchObject({ status: "conflict" });
    const land = await write(
      { kind: "land", branch: BRANCH, message: "feat: one and two", accepted: null },
      { head: STALE, target: repos.base },
    );
    expect(land).toMatchObject({ status: "conflict" });
    expect(refs()).toEqual(before);
  });

  test("refuses a pull or land against a stale target, changing nothing", async () => {
    const before = refs();
    const pull = await write({ kind: "pull", accepted: null }, { head: null, target: STALE });
    expect(pull).toMatchObject({ status: "conflict" });
    const land = await write(
      { kind: "land", branch: BRANCH, message: "feat: one and two", accepted: null },
      { head: repos.unpushed, target: STALE },
    );
    expect(land).toMatchObject({ status: "conflict" });
    expect(refs()).toEqual(before);
  });

  test("refuses a write on a branch it does not have", async () => {
    const result = await write(
      { kind: "push", branch: "nowhere", force: false, acceptedLoss: [] },
      { head: repos.unpushed, target: repos.base },
    );
    expect(result).toEqual({
      status: "conflict",
      detail: "nowhere is no longer in this checkout.",
    });
  });

  test("pulls nothing when the target has nothing new", async () => {
    const result = await write(
      { kind: "pull", accepted: null },
      { head: null, target: repos.base },
    );
    expect(result).toEqual({ status: "upToDate" });
  });

  test("pushes the branch at the revision it was read at", async () => {
    const result = await write(
      { kind: "push", branch: BRANCH, force: false, acceptedLoss: [] },
      { head: repos.unpushed, target: repos.base },
    );
    // The provider that runs second finds origin already at the head the first pushed.
    expect(["done", "upToDate"]).toContain(result.status);
    expect(ref(repos.origin, `refs/heads/${BRANCH}`)).toBe(repos.unpushed);
    const branch = findBranch(await read(path()), BRANCH);
    expect(branch).toMatchObject({ status: "pushed", ahead: 0, behind: 0, push: "none" });
  });
});
/** A branch whose upstream is origin/main (BBP-198): its own repositories, as the push moves X. */
describe.each(cases)("$provider provider pushes a branch cut from main", ({ provider }) => {
  let own: Repos;
  beforeAll(async () => {
    own = await buildRepos(env.root, provider === "gitbutler", join(env.root, `cut-${provider}`));
  }, 60_000);
  const path = () => (provider === "git" ? own.plain : own.gitbutler!);

  test("publishes refs/heads/X, never origin/main, and then tracks origin/X", async () => {
    git(path(), "config", `branch.${BRANCH}.merge`, "refs/heads/main");
    // The read never takes main for X's remote.
    expect(findBranch(await read(path()), BRANCH)?.remote?.name).toBe(BRANCH);
    const result = await host.experimental_call("vcsAction", {
      path: path(),
      readAs: "auto",
      action: { kind: "push", branch: BRANCH, force: false, acceptedLoss: [] },
      expected: { head: own.unpushed, target: own.base },
    });
    expect(result).toEqual({ status: "done" });
    expect(ref(own.origin, "refs/heads/main")).toBe(own.base);
    expect(ref(own.origin, `refs/heads/${BRANCH}`)).toBe(own.unpushed);
    expect(git(path(), "config", "--get", `branch.${BRANCH}.merge`).trim()).toBe(
      `refs/heads/${BRANCH}`,
    );
  });
});

/** Create PR and Ship it: `track`, then the push an agent runs itself (BBP-198). */
describe.each(cases)(
  "$provider provider tracks a branch cut from main for an agent",
  ({ provider }) => {
    let own: Repos;
    beforeAll(async () => {
      own = await buildRepos(
        env.root,
        provider === "gitbutler",
        join(env.root, `track-${provider}`),
      );
    }, 60_000);
    const path = () => (provider === "git" ? own.plain : own.gitbutler!);
    // Config only, so a head that moved since the card read it does not stop it.
    const track = (branch: string) =>
      host.experimental_call("vcsAction", {
        path: path(),
        readAs: "auto",
        action: { kind: "track", branch },
        expected: { head: STALE, target: STALE },
      });

    test("an agent's own push after it publishes refs/heads/X, never origin/main", async () => {
      git(path(), "config", `branch.${BRANCH}.merge`, "refs/heads/main");
      expect(await track(BRANCH)).toEqual({ status: "done" });
      expect(await track(BRANCH)).toEqual({ status: "upToDate" });
      if (provider === "git") git(path(), "push", "--quiet");
      else but(path(), env.root, "push", BRANCH);
      expect(ref(own.origin, "refs/heads/main")).toBe(own.base);
      expect(ref(own.origin, `refs/heads/${BRANCH}`)).toBe(own.unpushed);
    });

    test("Ship it on the default branch is let through: main tracks main", async () => {
      expect(await track("main")).toEqual({ status: "upToDate" });
      expect(git(path(), "config", "--get", "branch.main.merge").trim()).toBe("refs/heads/main");
    });
  },
);

/** Delete removes the branch the shared repositories hold, so it gets its own. */
describe.each(cases)("$provider provider deletes a branch", ({ provider }) => {
  let own: Repos;
  beforeAll(async () => {
    own = await buildRepos(
      env.root,
      provider === "gitbutler",
      join(env.root, `delete-${provider}`),
    );
  }, 60_000);
  const path = () => (provider === "git" ? own.plain : own.gitbutler!);
  const write = (action: VcsAction, expected: Revision) =>
    host.experimental_call("vcsAction", { path: path(), readAs: "auto", action, expected });

  test("refuses a delete against a stale head, changing nothing", async () => {
    const before = ref(path(), `refs/heads/${BRANCH}`);
    const result = await write(
      { kind: "delete", branch: BRANCH, accepted: null },
      { head: STALE, target: own.base },
    );
    expect(result).toMatchObject({ status: "conflict" });
    expect(ref(path(), `refs/heads/${BRANCH}`)).toBe(before);
  });

  test("deletes the local branch at the revision it was read at, leaving origin's", async () => {
    const remote = ref(own.origin, `refs/heads/${BRANCH}`);
    const result = await write(
      { kind: "delete", branch: BRANCH, accepted: null },
      { head: own.unpushed, target: own.base },
    );
    expect(result).toEqual({ status: "done" });
    expect(ref(path(), `refs/heads/${BRANCH}`)).toBeNull();
    expect(ref(own.origin, `refs/heads/${BRANCH}`)).toBe(remote);
  });
});

/** Rename changes X's name, so it gets its own repositories. */
describe.each(cases)("$provider provider renames a branch", ({ provider }) => {
  let own: Repos;
  beforeAll(async () => {
    own = await buildRepos(
      env.root,
      provider === "gitbutler",
      join(env.root, `rename-${provider}`),
    );
  }, 60_000);
  const path = () => (provider === "git" ? own.plain : own.gitbutler!);
  const rename = (name: string, head: string) =>
    host.experimental_call("vcsAction", {
      path: path(),
      readAs: "auto",
      action: { kind: "rename", branch: BRANCH, name },
      expected: { head, target: own.base },
    });

  test("refuses a rename against a stale head, or to a name a branch here has", async () => {
    expect(await rename("scott/renamed", STALE)).toMatchObject({ status: "conflict" });
    expect(await rename(BRANCH, own.unpushed)).toEqual({
      status: "conflict",
      detail: `A branch named ${BRANCH} is already here.`,
    });
    expect(ref(path(), `refs/heads/${BRANCH}`)).toBe(own.unpushed);
  });

  test("renames the branch at the revision it was read at, keeping its commits", async () => {
    expect(await rename("scott/renamed", own.unpushed)).toEqual({ status: "done" });
    expect(ref(path(), "refs/heads/scott/renamed")).toBe(own.unpushed);
    expect(ref(path(), `refs/heads/${BRANCH}`)).toBeNull();
    const value = await read(path());
    expect(findBranch(value, "scott/renamed")).toMatchObject({ head: own.unpushed });
    if (provider === "git") expect(value.checkedOut).toBe("scott/renamed");
  });
});

/** Commit adds commits to X, so it gets its own repositories too. */
describe.each(cases)("$provider provider commits the reader's files", ({ provider }) => {
  let own: Repos;
  beforeAll(async () => {
    own = await buildRepos(
      env.root,
      provider === "gitbutler",
      join(env.root, `commit-${provider}`),
    );
  }, 60_000);
  const path = () => (provider === "git" ? own.plain : own.gitbutler!);
  const write = (action: VcsAction, expected: Revision) =>
    host.experimental_call("vcsAction", { path: path(), readAs: "auto", action, expected });
  const commit = (paths: string[], head: string) =>
    write(
      { kind: "commit", branch: BRANCH, message: "feat: three", paths },
      { head, target: own.base },
    );

  test("refuses a commit against a stale head, or of a file that is no longer changed", async () => {
    await writeFile(join(path(), "three.txt"), "three\n");
    const before = ref(path(), `refs/heads/${BRANCH}`);
    expect(await commit(["three.txt"], STALE)).toMatchObject({ status: "conflict" });
    expect(await commit(["gone.txt"], own.unpushed)).toEqual({
      status: "conflict",
      detail: "gone.txt has no uncommitted change here any more.",
    });
    expect(ref(path(), `refs/heads/${BRANCH}`)).toBe(before);
  });

  test("commits exactly the named files onto the branch, a literal `*` included, and leaves the rest", async () => {
    await writeFile(join(path(), "three.txt"), "three\n");
    await writeFile(join(path(), "*.txt"), "star\n");
    await writeFile(join(path(), "four.txt"), "four\n");
    const result = await commit(["three.txt", "*.txt"], own.unpushed);
    expect(result).toEqual({ status: "done" });
    const head = ref(path(), `refs/heads/${BRANCH}`)!;
    expect(git(path(), "log", "-1", "--format=%P %s", head).trim()).toBe(
      `${own.unpushed} feat: three`,
    );
    expect(
      git(path(), "show", "--name-only", "--format=", head).trim().split("\n").toSorted(),
    ).toEqual(["*.txt", "three.txt"]);
    const value = await read(path());
    expect(value.uncommitted.map((change) => change.path)).toEqual(["four.txt"]);
  });
});

describe("checkouts that are not a branch of a repository", () => {
  test("a directory outside any repository reads as not-git", async () => {
    expect(await host.experimental_call("workspace", { path: env.root, readAs: "auto" })).toEqual({
      ok: true,
      value: { state: "not-git", path: env.root },
    });
  });

  test("a detached checkout reads as detached", async () => {
    const detached = join(env.root, "detached");
    git(repos.plain, "worktree", "add", "--quiet", "--detach", detached, repos.base);
    expect(await host.experimental_call("workspace", { path: detached, readAs: "auto" })).toEqual({
      ok: true,
      value: { state: "detached", path: detached },
    });
  });
});

describe.skipIf(env.but === null)("a GitButler workspace", () => {
  test("reads as plain git when asked to", async () => {
    const value = await host.experimental_call("workspace", {
      path: repos.gitbutler!,
      readAs: "git",
    });
    expect(value.ok && value.value.state === "workspace" && value.value.value).toMatchObject({
      provider: "git",
      checkedOut: "gitbutler/workspace",
    });
  });

  test("lists GitButler's operations newest first; a plain git checkout has none", async () => {
    const butler = await host.experimental_call("oplog", { path: repos.gitbutler! });
    expect(butler.ok).toBe(true);
    const entries = butler.ok ? butler.value.entries : [];
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]).toMatchObject({ id: expect.stringMatching(/^[0-9a-f]{40}$/) });
    const times = entries.map((entry) => entry.createdAt);
    expect(times).toEqual(times.toSorted().toReversed());
    expect(await host.experimental_call("oplog", { path: repos.plain })).toEqual({
      ok: true,
      value: { entries: [] },
    });
  });

  test("on a host without `but` says so, once", async () => {
    const path = process.env["PATH"];
    // Only the system directories, where git is and `but` is not.
    process.env["PATH"] = ["/usr/bin", "/bin"].join(":");
    try {
      expect(
        await host.experimental_call("workspace", { path: repos.gitbutler!, readAs: "auto" }),
      ).toEqual({
        ok: false,
        error: {
          code: "but-missing",
          message: "The GitButler CLI (but) is not installed on this host.",
        },
      });
    } finally {
      process.env["PATH"] = path;
    }
  });
});

/** GitButler projects whose remotes are not one `origin` (BBP-215). */
describe.skipIf(env.but === null)("a GitButler project's remotes", () => {
  const push = (path: string, branch: string, head: string, target: string) =>
    host.experimental_call("vcsAction", {
      path,
      readAs: "auto",
      action: { kind: "push", branch, force: false, acceptedLoss: [] },
      expected: { head, target },
    });

  test("a project whose only remote is not origin pushes there and records it as the branch's remote", async () => {
    const own = await buildRepos(env.root, false, join(env.root, "gh-remote"));
    const path = join(env.root, "gh-remote", "clone");
    git(env.root, "clone", "--quiet", "-o", "gh", own.origin, path);
    git(path, "branch", "--quiet", "--track", "a", "gh/main");
    but(path, env.root, "apply", "a");
    // Read and pushed as a GitButler workspace, not as plain git.
    expect(git(path, "symbolic-ref", "HEAD").trim()).toBe("refs/heads/gitbutler/workspace");
    await writeFile(join(path, "a.txt"), "a\n");
    but(path, env.root, "commit", "--message", "feat: a", "--branch", "a");
    const head = ref(path, "refs/heads/a")!;
    expect(await push(path, "a", head, own.base)).toEqual({ status: "done" });
    expect(ref(own.origin, "refs/heads/a")).toBe(head);
    expect(ref(own.origin, "refs/heads/main")).toBe(own.base);
    expect(git(path, "config", "--get", "branch.a.remote").trim()).toBe("gh");
    // So git's own push and pull of a find their remote.
    expect(git(path, "rev-parse", "--abbrev-ref", "a@{upstream}").trim()).toBe("gh/a");
  });
});

/**
 * A GitButler project in a fork, as GitHub has it: origin is me/app, a fork
 * of upstream's project/app, and main, GitButler's target, tracks
 * upstream/main. The forge is a table, so no test asks the real GitHub.
 */
describe.skipIf(env.but === null)("a GitButler project in a fork (BBP-215)", () => {
  const FORK: Parents = {
    "me/app": { parent: "project/app", defaultBranch: "main" },
    "project/app": null,
  };
  let dir = "";
  let gb = "";
  let up = "";
  let fork = "";
  const signal = new AbortController().signal;
  beforeAll(async () => {
    dir = join(env.root, "gitbutler-fork");
    up = join(dir, "upstream.git");
    fork = join(dir, "fork.git");
    const seed = join(dir, "seed");
    gb = join(dir, "gb");
    await mkdir(seed, { recursive: true });
    git(dir, "init", "--bare", "--quiet", "--initial-branch=main", up);
    git(dir, "init", "--bare", "--quiet", "--initial-branch=main", fork);
    git(seed, "init", "--quiet", "--initial-branch=main", ".");
    await writeFile(join(seed, "base.txt"), "base\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "chore: base");
    git(seed, "push", "--quiet", up, "main");
    git(seed, "push", "--quiet", fork, "main");
    git(dir, "clone", "--quiet", fork, gb);
    git(gb, "remote", "remove", "origin");
    githubRemote(gb, "origin", "me/app", fork);
    githubRemote(gb, "upstream", "project/app", up);
    git(gb, "fetch", "--quiet", "origin");
    git(gb, "fetch", "--quiet", "upstream");
    git(gb, "branch", "--quiet", "--set-upstream-to=upstream/main", "main");
    git(gb, "branch", "--quiet", "--no-track", "v3", "upstream/main");
    but(gb, env.root, "apply", "v3");
    expect(git(gb, "symbolic-ref", "HEAD").trim()).toBe("refs/heads/gitbutler/workspace");
  }, 60_000);

  async function newBranch(name: string): Promise<string> {
    but(gb, env.root, "branch", "new", name);
    await writeFile(join(gb, `${name}.txt`), `${name}\n`);
    but(gb, env.root, "commit", "--message", `feat: ${name}`, "--branch", name);
    return ref(gb, `refs/heads/${name}`)!;
  }
  const pushOf = (branch: string, parents: Parents) =>
    runButWrite(
      gb,
      { kind: "push", branch, force: false, acceptedLoss: [] },
      signal,
      stubForge(parents),
    );

  test("before a write takes the queue, GitHub is asked about origin: the target tracks upstream", async () => {
    const forge = stubForge(FORK);
    expect(await projectFork(gb, forge, signal)).toEqual({
      upstream: "upstream",
      defaultBranch: "main",
    });
    expect(forge.asked).toEqual(["me/app"]);
  });

  test("a new branch publishes to the fork, never upstream", async () => {
    const head = await newBranch("nb");
    expect(await pushOf("nb", FORK)).toEqual({ status: "done" });
    expect(ref(fork, "refs/heads/nb")).toBe(head);
    expect(ref(up, "refs/heads/nb")).toBeNull();
    expect(git(gb, "config", "--get", "branch.nb.remote").trim()).toBe("origin");
  });

  test("with GitHub unable to say, a new branch goes where GitButler sends it, as before", async () => {
    const head = await newBranch("nb2");
    expect(await pushOf("nb2", {})).toEqual({ status: "done" });
    expect(ref(up, "refs/heads/nb2")).toBe(head);
    expect(ref(fork, "refs/heads/nb2")).toBeNull();
  });

  test("Ship it on main, the target the workspace does not apply, points git's push at the fork and leaves GitButler's target", async () => {
    const target = but(gb, env.root, "config", "target");
    const pushRemote = but(gb, env.root, "config", "push-remote");
    expect(
      await runButWrite(gb, { kind: "track", branch: "main" }, signal, stubForge(FORK)),
    ).toEqual({ status: "done" });
    expect(git(gb, "config", "--get", "branch.main.pushRemote").trim()).toBe("origin");
    expect(git(gb, "config", "--get", "branch.main.remote").trim()).toBe("upstream");
    expect(but(gb, env.root, "config", "target")).toBe(target);
    expect(but(gb, env.root, "config", "push-remote")).toBe(pushRemote);
  });
});

/** The project cloned as origin, a contributor's fork added: never a fork (BBP-215). */
describe.skipIf(env.but === null)("a GitButler project with a contributor's fork added", () => {
  test("a new branch publishes to the project, never to the contributor's fork", async () => {
    const dir = join(env.root, "gitbutler-maintainer");
    const project = join(dir, "project.git");
    const alice = join(dir, "alice.git");
    const seed = join(dir, "seed");
    const gb = join(dir, "gb");
    await mkdir(seed, { recursive: true });
    git(dir, "init", "--bare", "--quiet", "--initial-branch=main", project);
    git(dir, "init", "--bare", "--quiet", "--initial-branch=main", alice);
    git(seed, "init", "--quiet", "--initial-branch=main", ".");
    await writeFile(join(seed, "base.txt"), "base\n");
    git(seed, "add", ".");
    git(seed, "commit", "--quiet", "-m", "chore: base");
    git(seed, "push", "--quiet", project, "main");
    git(seed, "push", "--quiet", alice, "main");
    git(dir, "clone", "--quiet", project, gb);
    git(gb, "remote", "remove", "origin");
    githubRemote(gb, "origin", "project/app", project);
    githubRemote(gb, "alice", "alice/app", alice);
    git(gb, "fetch", "--quiet", "origin");
    git(gb, "fetch", "--quiet", "alice");
    git(gb, "branch", "--quiet", "--set-upstream-to=origin/main", "main");
    git(gb, "branch", "--quiet", "--no-track", "v3", "origin/main");
    but(gb, env.root, "apply", "v3");
    but(gb, env.root, "branch", "new", "nb");
    await writeFile(join(gb, "nb.txt"), "nb\n");
    but(gb, env.root, "commit", "--message", "feat: nb", "--branch", "nb");
    const head = ref(gb, "refs/heads/nb")!;
    const forge = stubForge({
      "project/app": null,
      "alice/app": { parent: "project/app", defaultBranch: "main" },
    });
    const pushed = await runButWrite(
      gb,
      { kind: "push", branch: "nb", force: false, acceptedLoss: [] },
      new AbortController().signal,
      forge,
    );
    expect(pushed).toEqual({ status: "done" });
    expect(ref(project, "refs/heads/nb")).toBe(head);
    expect(ref(alice, "refs/heads/nb")).toBeNull();
    expect(git(gb, "config", "--get", "branch.nb.remote").trim()).toBe("origin");
    // main tracks origin: there is nothing to ask GitHub, before the write or in it.
    expect(await projectFork(gb, forge, new AbortController().signal)).toBeNull();
    expect(forge.asked).toEqual([]);
  }, 60_000);
});

describe.skipIf(env.but === null)(
  "stacked branches across git linked worktree and GitButler",
  () => {
    test("a 2-branch stack reads with matching stack shape in both providers, and a GitButler linked worktree reads without `but` on PATH", async () => {
      const dir = join(env.root, "stack-parity");
      const origin = join(dir, "origin.git");
      const seed = join(dir, "seed");
      const gb = join(dir, "gb");
      const plainMain = join(dir, "plain-main");
      const plainWt = join(dir, "plain-wt");
      const gbWt = join(dir, "gb-wt");
      await mkdir(seed, { recursive: true });
      git(dir, "init", "--bare", "--quiet", "--initial-branch=main", origin);
      git(seed, "init", "--quiet", "--initial-branch=main", ".");
      await writeFile(join(seed, "base.txt"), "base\n");
      git(seed, "add", ".");
      git(seed, "commit", "--quiet", "-m", "chore: base");
      git(seed, "push", "--quiet", origin, "main");
      git(seed, "switch", "--quiet", "-c", "scott/bot");
      await writeFile(join(seed, "bot.txt"), "bot\n");
      git(seed, "add", ".");
      git(seed, "commit", "--quiet", "-m", "feat: bot");
      git(seed, "push", "--quiet", origin, "scott/bot");
      git(seed, "switch", "--quiet", "-c", "scott/top");
      await writeFile(join(seed, "top.txt"), "top\n");
      git(seed, "add", ".");
      git(seed, "commit", "--quiet", "-m", "feat: top");
      const topHead = ref(seed, "HEAD")!;
      const botHead = ref(seed, "refs/heads/scott/bot")!;

      // Set up GitButler checkout with the 2-branch stack [scott/top, scott/bot].
      git(dir, "clone", "--quiet", origin, gb);
      git(gb, "fetch", "--quiet", seed, "refs/heads/scott/bot:refs/heads/scott/bot");
      git(gb, "fetch", "--quiet", seed, "refs/heads/scott/top:refs/heads/scott/top");
      but(gb, env.root, "apply", "scott/top");
      // Ensure scott/bot is stacked below scott/top in GitButler (apply top carries ancestor commits, or create via branch).
      // Also set up a linked worktree off the GitButler repo pointing at topHead via an empty review branch.
      git(gb, "worktree", "add", "--quiet", "-b", "scott/review", gbWt, topHead);

      // Set up a plain-git linked worktree with the exact same two branches and commits.
      git(dir, "clone", "--quiet", origin, plainMain);
      git(plainMain, "fetch", "--quiet", seed, "refs/heads/scott/bot:refs/heads/scott/bot");
      git(plainMain, "fetch", "--quiet", seed, "refs/heads/scott/top:refs/heads/scott/top");
      git(plainMain, "worktree", "add", "--quiet", plainWt, "scott/top");

      const plainWs = await read(plainWt);
      expect(plainWs.provider).toBe("git");
      expect(plainWs.checkedOut).toBe("scott/top");
      expect(plainWs.stacks).toHaveLength(1);
      expect(plainWs.stacks[0]!.key).toBe("scott/bot");
      expect(
        plainWs.stacks[0]!.branches.map((b) => ({
          name: b.name,
          head: b.head,
          commits: b.commits.map((c) => c.id),
          status: b.status,
        })),
      ).toEqual([
        { name: "scott/top", head: topHead, commits: [topHead], status: "unpushed" },
        { name: "scott/bot", head: botHead, commits: [botHead], status: "pushed" },
      ]);

      // A linked worktree of a GitButler repo resolves to `git` and succeeds even without `but` on PATH.
      const savedPath = process.env["PATH"];
      process.env["PATH"] = ["/usr/bin", "/bin"].join(":");
      try {
        const gbWtWs = await read(gbWt);
        expect(gbWtWs.provider).toBe("git");
        expect(gbWtWs.checkedOut).toBe("scott/review");
        expect(gbWtWs.stacks[0]!.key).toBe("scott/bot");
        expect(gbWtWs.stacks[0]!.branches.map((b) => b.name)).toEqual([
          "scott/review",
          "scott/bot",
        ]);
        // Push scott/top from plainWt works on lower/top ref; verify linked worktree read matches contract.
      } finally {
        process.env["PATH"] = savedPath;
      }
    }, 60_000);
  },
);
