import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { findBranch, type Revision, type VcsAction, type WorkspaceValue } from "../core/change.ts";
import { isolate } from "../../test/isolate.ts";
import { BRANCH, buildRepos, git, ref, type Repos } from "../../test/repos.ts";
import hostEntry from "./host.ts";

const env = await isolate("source-control-contract");
const host = experimental_createHostEntryHarness(hostEntry);
let repos: Repos;

beforeAll(async () => {
  repos = await buildRepos(env.root);
}, 60_000);

afterAll(async () => {
  await host.experimental_dispose();
  await env.cleanup();
});

const STALE = "0".repeat(40);

async function read(path: string): Promise<WorkspaceValue> {
  const result = await host.experimental_call("workspace", { path });
  if (!result.ok) throw new Error(result.error.message);
  if (result.value.state !== "workspace") throw new Error(`read as ${result.value.state}`);
  return result.value.value;
}

describe("Git", () => {
  const path = () => repos.plain;
  test("reads one commit's patches", async () => {
    const result = await host.experimental_call("patches", {
      path: path(),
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
    host.experimental_call("vcsAction", { path: path(), action, expected });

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
    expect(result.status).toBe("done");
    expect(ref(repos.origin, `refs/heads/${BRANCH}`)).toBe(repos.unpushed);
    const branch = findBranch(await read(path()), BRANCH);
    expect(branch).toMatchObject({ status: "pushed", ahead: 0, behind: 0, push: "none" });
  });
});
/** A branch whose upstream is origin/main (BBP-198): its own repositories, as the push moves X. */
describe("Git pushes a branch cut from main", () => {
  let own: Repos;
  beforeAll(async () => {
    own = await buildRepos(join(env.root, `cut`));
  }, 60_000);
  const path = () => own.plain;

  test("publishes refs/heads/X, never origin/main, and then tracks origin/X", async () => {
    git(path(), "config", `branch.${BRANCH}.merge`, "refs/heads/main");
    // The read never takes main for X's remote.
    expect(findBranch(await read(path()), BRANCH)?.remote?.name).toBe(BRANCH);
    const result = await host.experimental_call("vcsAction", {
      path: path(),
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

/** Create PR and Ship to main: `track`, then the push an agent runs itself (BBP-198). */
describe("Git tracks a branch cut from main for an agent", () => {
  let own: Repos;
  beforeAll(async () => {
    own = await buildRepos(join(env.root, `track`));
  }, 60_000);
  const path = () => own.plain;
  // Config only, so a head that moved since the card read it does not stop it.
  const track = (branch: string) =>
    host.experimental_call("vcsAction", {
      path: path(),
      action: { kind: "track", branch },
      expected: { head: STALE, target: STALE },
    });

  test("an agent's own push after it publishes refs/heads/X, never origin/main", async () => {
    git(path(), "config", `branch.${BRANCH}.merge`, "refs/heads/main");
    expect(await track(BRANCH)).toEqual({ status: "done" });
    expect(await track(BRANCH)).toEqual({ status: "upToDate" });
    git(path(), "push", "--quiet");
    expect(ref(own.origin, "refs/heads/main")).toBe(own.base);
    expect(ref(own.origin, `refs/heads/${BRANCH}`)).toBe(own.unpushed);
  });

  test("Ship to main on the default branch is let through: main tracks main", async () => {
    expect(await track("main")).toEqual({ status: "upToDate" });
    expect(git(path(), "config", "--get", "branch.main.merge").trim()).toBe("refs/heads/main");
  });
});

/** Delete removes the branch the shared repositories hold, so it gets its own. */
describe("Git deletes a branch", () => {
  let own: Repos;
  beforeAll(async () => {
    own = await buildRepos(join(env.root, `delete`));
  }, 60_000);
  const path = () => own.plain;
  const write = (action: VcsAction, expected: Revision) =>
    host.experimental_call("vcsAction", { path: path(), action, expected });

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
describe("Git renames a branch", () => {
  let own: Repos;
  beforeAll(async () => {
    own = await buildRepos(join(env.root, `rename`));
  }, 60_000);
  const path = () => own.plain;
  const rename = (name: string, head: string) =>
    host.experimental_call("vcsAction", {
      path: path(),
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
    expect(value.checkedOut).toBe("scott/renamed");
  });
});

/** Commit adds commits to X, so it gets its own repositories too. */
describe("Git commits the reader's files", () => {
  let own: Repos;
  beforeAll(async () => {
    own = await buildRepos(join(env.root, `commit`));
  }, 60_000);
  const path = () => own.plain;
  const write = (action: VcsAction, expected: Revision) =>
    host.experimental_call("vcsAction", { path: path(), action, expected });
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
    expect(await host.experimental_call("workspace", { path: env.root })).toEqual({
      ok: true,
      value: { state: "not-git", path: env.root },
    });
  });

  test("a detached checkout reads as detached", async () => {
    const detached = join(env.root, "detached");
    git(repos.plain, "worktree", "add", "--quiet", "--detach", detached, repos.base);
    expect(await host.experimental_call("workspace", { path: detached })).toEqual({
      ok: true,
      value: { state: "detached", path: detached },
    });
  });
});
