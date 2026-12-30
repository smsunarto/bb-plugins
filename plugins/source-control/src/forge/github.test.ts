import type { ExecFileException } from "node:child_process";
import { expect, test } from "vite-plus/test";
import { runResult } from "./exec-gh.ts";
import {
  accountExec,
  GhError,
  readAccounts,
  graphql,
  graphqlError,
  readPullRequest,
  type Exec,
} from "./github.ts";
import { mergeAt, readMergePolicy } from "./merge.ts";
import { readLanded, readWatch } from "./watch.ts";

const repo = { owner: "acme", name: "api" };

test.each([
  "You are not logged into any GitHub hosts. To log in, run: gh auth login",
  "You are not logged into any accounts on github.com",
  'Hostname "github.com" not found among authenticated GitHub hosts',
  "github.com\n  X Failed to log in to github.com account mira (keyring)",
])("nobody is signed in when gh says so: %s", async (stderr) => {
  expect(await readAccounts(async () => ({ code: 1, stdout: "", stderr }))).toEqual([]);
});

test("an older gh's refused token is a failed read that says how to sign in", async () => {
  const stderr = `github.com
  X github.com: authentication failed
  - The github.com token in ~/.config/gh/hosts.yml is no longer valid.
  - To re-authenticate, run: gh auth login -h github.com`;
  await expect(readAccounts(async () => ({ code: 1, stdout: "", stderr }))).rejects.toThrow(
    "GitHub CLI is not signed in. Run `gh auth login`.",
  );
});

const TIMED_OUT = "github.com\n  X Timeout trying to log in to github.com account mira (keyring)";
const spawnFailed = Object.assign(new Error("spawn gh EACCES"), { code: "EACCES" });
test.each([
  ["gh could not start", runResult(spawnFailed as unknown as ExecFileException, "", "")],
  ["it said nothing", { code: 0, stdout: "", stderr: "" }],
  ["it broke", { code: 1, stdout: "", stderr: "failed to read configuration" }],
  ["it could not reach an account", { code: 1, stdout: "", stderr: TIMED_OUT }],
  [
    "it could not reach one of two",
    {
      code: 1,
      stdout: "",
      stderr: `${TIMED_OUT}\n  X Failed to log in to github.com account work (keyring)`,
    },
  ],
])("no login is a failed read, not signed out, when %s", async (_what, result) => {
  await expect(readAccounts(async () => result)).rejects.toBeInstanceOf(GhError);
});
const node = (number: number, state: "OPEN" | "MERGED", headRefName = "feature") => ({
  number,
  url: `https://github.com/acme/api/pull/${number}`,
  title: "Route gh",
  state,
  isDraft: false,
  headRefName,
  headRefOid: "c0ffee",
  baseRefName: "main",
  reviewDecision: null,
  headRepositoryOwner: { login: "scott" },
});

/** GitHub holding `prs` on branch "feature", recording which query each call ran. */
function github(prs: ReturnType<typeof node>[]) {
  const calls: string[] = [];
  const exec: Exec = async (_args, { stdin }) => {
    const { query, variables } = JSON.parse(String(stdin)) as {
      query: string;
      variables: { number?: number };
    };
    const one = query.includes("pullRequest(number:");
    calls.push(one ? `#${variables.number}` : "list");
    const data = one
      ? { repository: { pullRequest: prs.find((pr) => pr.number === variables.number) ?? null } }
      : { repository: { pullRequests: { nodes: prs } } };
    return { code: 0, stdout: JSON.stringify({ data }), stderr: "" };
  };
  return { exec, calls };
}

test("a branch's pull request is chosen from a cheap list, then read alone", async () => {
  const gh = github([node(7, "MERGED"), node(9, "OPEN")]);
  const read = await readPullRequest(gh.exec, { repo, headOwner: "scott", branch: "feature" });
  expect(read.pullRequest).toMatchObject({ number: 9, state: "open" });
  expect(gh.calls).toEqual(["list", "#9"]);
});

test("a known open pull request is read by number in one call", async () => {
  const gh = github([node(9, "OPEN")]);
  const query = { repo, headOwner: "scott", branch: "feature", open: 9 };
  expect((await readPullRequest(gh.exec, query)).pullRequest).toMatchObject({ number: 9 });
  expect(gh.calls).toEqual(["#9"]);
});

test("a known pull request that merged sends the read back to the branch's list", async () => {
  const gh = github([node(9, "MERGED"), node(11, "OPEN")]);
  const query = { repo, headOwner: "scott", branch: "feature", open: 9 };
  expect((await readPullRequest(gh.exec, query)).pullRequest).toMatchObject({ number: 11 });
  expect(gh.calls).toEqual(["#9", "list", "#11"]);
});

test("a branch with no pull request costs one call", async () => {
  const gh = github([]);
  const read = await readPullRequest(gh.exec, { repo, headOwner: "scott", branch: "feature" });
  expect(read).toEqual({ pullRequest: null, checks: null, threads: null });
  expect(gh.calls).toEqual(["list"]);
});

test("runResult classifies caller abort before killed timeout", () => {
  const killedErr = Object.assign(new Error("killed"), { killed: true }) as ExecFileException;
  expect(runResult(killedErr, "", "", true)).toMatchObject({ failure: "aborted" });
  expect(runResult(killedErr, "", "", false)).toMatchObject({ failure: "timeout" });
});

test("readPullRequest uses checkRunCountsByState and statusContextCountsByState for >100 checks", async () => {
  const exec: Exec = async () => ({
    code: 0,
    stderr: "",
    stdout: JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            ...node(9, "OPEN"),
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: true },
                        checkRunCountsByState: [
                          { state: "SUCCESS", count: 100 },
                          { state: "FAILURE", count: 2 },
                          { state: "IN_PROGRESS", count: 3 },
                        ],
                        statusContextCountsByState: [{ state: "PENDING", count: 1 }],
                        nodes: [
                          {
                            __typename: "CheckRun",
                            name: "build",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  });
  const read = await readPullRequest(exec, {
    repo,
    headOwner: "scott",
    branch: "feature",
    open: 9,
  });
  expect(read.pullRequest?.checks).toEqual({ passed: 100, failed: 2, pending: 4 });
  expect(read.checks?.more).toBe(true);
});

test("graphqlError classifies rate-limit messages without type and graphql tolerates partial errors with root data", async () => {
  expect(graphqlError({ message: "You have exceeded a secondary rate limit" }).code).toBe(
    "rate-limited",
  );
  const partialExec: Exec = async () => ({
    code: 1,
    stderr: "",
    stdout: JSON.stringify({
      data: { repository: { pullRequest: { number: 9 } } },
      errors: [{ message: "Could not resolve one timeline node" }],
    }),
  });
  const data = await graphql<{ repository?: { pullRequest?: { number: number } | null } }>(
    partialExec,
    "query {}",
    {},
    undefined,
    { hasData: (d) => d.repository?.pullRequest != null },
  );
  expect(data.repository?.pullRequest?.number).toBe(9);

  const missingExec: Exec = async () => ({
    code: 1,
    stderr: "",
    stdout: JSON.stringify({
      data: { repository: { pullRequest: null } },
      errors: [{ type: "NOT_FOUND", message: "Could not resolve to a PullRequest" }],
    }),
  });
  await expect(
    graphql<{ repository?: { pullRequest?: { number: number } | null } }>(
      missingExec,
      "query {}",
      {},
      undefined,
      { hasData: (d) => d.repository?.pullRequest != null },
    ),
  ).rejects.toMatchObject({ code: "not-found" });
});

test("accountExec coalesces concurrent token fetches and evicts on unauthenticated", async () => {
  let tokenCalls = 0;
  let unauthOnce = true;
  const exec: Exec = async (args) => {
    if (args[0] === "auth" && args[1] === "token") {
      tokenCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { code: 0, stdout: `tok-${tokenCalls}\n`, stderr: "" };
    }
    if (unauthOnce) {
      unauthOnce = false;
      return { code: 1, stdout: "", stderr: "HTTP 401: Bad credentials" };
    }
    return { code: 0, stdout: "ok", stderr: "" };
  };
  const asAccount = accountExec(exec, () => 1_000);
  const run = asAccount("alice", false);
  await Promise.all([run(["api", "user"], {}), run(["api", "user"], {})]);
  expect(tokenCalls).toBe(1);
  // Previous call saw HTTP 401 and evicted the cached token, so next call fetches a fresh token.
  const next = await run(["api", "user"], {});
  expect(next.code).toBe(0);
  expect(tokenCalls).toBe(2);
});

test.each(["retarget", "offline", "stale", "confirmed"])(
  "merge verifies the resulting target without retrying the write (%s)",
  async (mode) => {
    let writes = 0;
    const expectedHead = "a".repeat(40);
    const exec: Exec = async (args) => {
      if (args.includes("PUT")) {
        writes++;
        return { code: 0, stdout: JSON.stringify({ merged: true, message: "ok" }), stderr: "" };
      }
      if (writes && mode === "offline") throw new Error("offline");
      const pullRequest = {
        state: writes && mode !== "stale" ? "MERGED" : "OPEN",
        isDraft: false,
        headRefOid: expectedHead,
        mergeStateStatus: "CLEAN",
        baseRefName: writes && mode === "retarget" ? "release" : "main",
      };
      const repository = {
        pullRequest,
        mergeCommitAllowed: true,
        squashMergeAllowed: true,
        rebaseMergeAllowed: false,
        viewerPermission: "WRITE",
      };
      return { code: 0, stdout: JSON.stringify({ data: { repository } }), stderr: "" };
    };
    const merge = () =>
      mergeAt(exec, { repo, expectedHead, expectedBase: "main", method: "squash", number: 9 });
    if (mode === "confirmed") await expect(merge()).resolves.toEqual({ status: "done" });
    else if (mode === "retarget") {
      await expect(merge()).rejects.toThrow("merged into release");
      await expect(merge()).rejects.toThrow("merged into release");
    } else await expect(merge()).rejects.toThrow("Could not confirm");
    expect(writes).toBe(1);
  },
);

test("readMergePolicy throws GhError(not-found) on null pullRequest and mergeAt passes 60s timeout + handles bad JSON", async () => {
  const missingExec: Exec = async () => ({
    code: 0,
    stdout: JSON.stringify({ data: { repository: { pullRequest: null } } }),
    stderr: "",
  });
  await expect(readMergePolicy(missingExec, { repo, number: 99 })).rejects.toBeInstanceOf(GhError);
  await expect(readMergePolicy(missingExec, { repo, number: 99 })).rejects.toMatchObject({
    code: "not-found",
  });

  const timeouts: (number | undefined)[] = [];
  const badJsonExec: Exec = async (args, options) => {
    if (args.includes("graphql")) {
      return {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          data: {
            repository: {
              mergeCommitAllowed: true,
              squashMergeAllowed: true,
              rebaseMergeAllowed: false,
              viewerPermission: "WRITE",
              pullRequest: {
                state: "OPEN",
                isDraft: false,
                headRefOid: "a".repeat(40),
                baseRefName: "main",
                mergeStateStatus: "CLEAN",
              },
            },
          },
        }),
      };
    }
    timeouts.push(options.timeoutMs);
    return { code: 0, stdout: "not json", stderr: "" };
  };
  await expect(
    mergeAt(badJsonExec, {
      repo,
      number: 9,
      method: "squash",
      expectedHead: "a".repeat(40),
      expectedBase: "main",
    }),
  ).rejects.toMatchObject({ code: "failed" });
  expect(timeouts).toEqual([60_000]);
});

test("readWatch preserves overflow check states and slices activity categories independently", async () => {
  const threadComments = Array.from({ length: 400 }, (_, i) => ({
    id: `tc-${i}`,
    url: `https://github.com/acme/api/pull/9#discussion_r${i}`,
    author: { login: "bob" },
  }));
  const exec: Exec = async () => ({
    code: 0,
    stderr: "",
    stdout: JSON.stringify({
      data: {
        rateLimit: { remaining: 5000, resetAt: "2026-12-09T05:00:00Z" },
        viewer: { login: "scott" },
        repository: {
          pullRequest: {
            url: "https://github.com/acme/api/pull/9",
            title: "Big PR",
            state: "OPEN",
            baseRefName: "main",
            mergeStateStatus: "CLEAN",
            headRefOid: "abc1234",
            comments: {
              nodes: [
                {
                  id: "ic-1",
                  url: "https://github.com/acme/api/pull/9#c1",
                  author: { login: "alice" },
                },
              ],
            },
            reviews: {
              nodes: [
                {
                  id: "rev-1",
                  url: "https://github.com/acme/api/pull/9#r1",
                  state: "APPROVED",
                  body: "LGTM",
                  author: { login: "alice" },
                },
              ],
            },
            reviewThreads: {
              nodes: [{ path: "src/a.ts", line: 10, comments: { nodes: threadComments } }],
            },
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      contexts: {
                        pageInfo: { hasNextPage: true },
                        checkRunCountsByState: [
                          { state: "SUCCESS", count: 100 },
                          { state: "FAILURE", count: 1 },
                          { state: "IN_PROGRESS", count: 2 },
                        ],
                        statusContextCountsByState: [],
                        nodes: [
                          {
                            __typename: "CheckRun",
                            databaseId: 1,
                            name: "build",
                            status: "COMPLETED",
                            conclusion: "SUCCESS",
                            detailsUrl: null,
                          },
                        ],
                      },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    }),
  });
  const read = await readWatch(exec, { owner: "acme", repo: "api", number: 9 });
  expect(read.checks.checks.some((c) => c.state === "failure")).toBe(true);
  expect(read.checks.checks.some((c) => c.state === "pending")).toBe(true);
  expect(read.activity.some((a) => a.id === "ic-1")).toBe(true);
  expect(read.activity.some((a) => a.id === "rev-1")).toBe(true);
  expect(read.activity.length).toBeLessThanOrEqual(500);
});

test("readLanded bounds concurrent GitHub calls to 4", async () => {
  let inFlight = 0;
  let peak = 0;
  const exec: Exec = async (_args, { stdin }) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 15));
    inFlight -= 1;
    const { variables } = JSON.parse(String(stdin)) as { variables: { number: number } };
    return {
      code: 0,
      stderr: "",
      stdout: JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              url: `https://github.com/acme/api/pull/${variables.number}`,
              title: `PR #${variables.number}`,
              state: "MERGED",
            },
          },
        },
      }),
    };
  };
  const prs = Array.from({ length: 10 }, (_, i) => ({ owner: "acme", repo: "api", number: i + 1 }));
  const landed = await readLanded(exec, { prs, commits: [] });
  expect(landed.prs).toHaveLength(10);
  expect(peak).toBeLessThanOrEqual(4);
});
