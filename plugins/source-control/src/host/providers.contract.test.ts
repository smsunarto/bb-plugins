import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { type Revision, type VcsAction } from "../core/change.ts";
import { isolate } from "../../test/isolate.ts";
import { BRANCH, buildRepos, ref, type Repos } from "../../test/repos.ts";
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

describe("Git", () => {
  const path = () => repos.plain;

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
});
