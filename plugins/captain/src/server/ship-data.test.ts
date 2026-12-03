import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { activeTasksTag } from "../contract/rpc.ts";
import { isShipCaution, type ShipChecks, type ShipPullRequest } from "../contract/ship.ts";
import {
  briefRemoteSaysDirectShip,
  countReviewRounds,
  EMPTY_CHECKS,
  extractShipNote,
  isDirectShipRepo,
  isSafeRef,
  isSafeRepo,
  parseBriefTargetBranch,
  parseExactHeadPullRequest,
  parsePrNumberFromText,
  parseRepoFromDrive,
  parseRepoFromPrUrl,
  parseTargetBranchFromText,
  splitUnifiedDiffByPath,
  summarizeChecks,
  type CompareData,
  type ShipDataProvider,
  type ShipRepoInfo,
} from "./ship-data.ts";
import { captainHost, newCaptain } from "../../test/test-host.ts";

function runCli(host: Awaited<ReturnType<typeof captainHost>>, args: string[], threadId: string) {
  return host.harness.behavior.runCli(args, { threadId });
}

function attachImplement(
  host: Awaited<ReturnType<typeof captainHost>>,
  captainId: string,
  taskId: string,
  threadId: string,
  branch: string,
) {
  host.addThread({ id: threadId, parentThreadId: captainId, environmentBranchName: branch });
  host.attach(taskId, threadId, "Captain Implement · 1");
  host.server.store.putCrewRole({
    threadId,
    captainId,
    role: "implement",
    reportDueSince: null,
    contractSent: true,
    baseBranch: "main",
  });
}

function expectTasksUntouched(host: Awaited<ReturnType<typeof captainHost>>) {
  expect(host.tasks.calls.filter((call) => call.method === "setField")).toHaveLength(0);
}

function writeRepoFile(
  host: Awaited<ReturnType<typeof captainHost>>,
  captainId: string,
  prefix: string,
  content: string,
) {
  const dir = join(host.storageRoot, captainId, "repos");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${prefix}.md`), content);
}

const DEFAULT_MERGE_BASE = "0".repeat(40);

function makeCompare(
  head: string,
  filePath = "src/a.ts",
  patch = "@@ -1 +1 @@\n-old\n+new",
): CompareData {
  return {
    mergeBase: DEFAULT_MERGE_BASE,
    commits: [{ sha: head, subject: `feat: commit ${head.slice(0, 7)}` }],
    commitsTruncated: false,
    files: [
      {
        path: filePath,
        previousPath: null,
        status: "modified",
        additions: 4,
        deletions: 1,
        binary: false,
      },
    ],
    filesTruncated: false,
    totalAdditions: 4,
    totalDeletions: 1,
    patches: new Map([[filePath, patch]]),
  };
}

describe("ship-data pure parsers & validators", () => {
  test("validates safe repos, refs, and HTTPS-only PR URLs", () => {
    expect(isSafeRepo("smsunarto/bb-plugins")).toBe(true);
    expect(isSafeRepo("-evil/repo")).toBe(false);
    expect(isSafeRepo("owner/-repo")).toBe(false);
    expect(isSafeRepo("owner/..repo")).toBe(false);

    expect(isSafeRef("main")).toBe(true);
    expect(isSafeRef("release/v2.1")).toBe(true);
    expect(isSafeRef("-main")).toBe(false);
    expect(isSafeRef("a/../b")).toBe(false);
    expect(isSafeRef("..")).toBe(false);
    expect(isSafeRef("main/")).toBe(false);

    expect(parseRepoFromPrUrl("https://github.com/smsunarto/bb-plugins/pull/285")).toEqual({
      repo: "smsunarto/bb-plugins",
      number: 285,
    });
    // Non-HTTPS or deep file links are rejected by review-request's parser.
    expect(parseRepoFromPrUrl("http://github.com/smsunarto/bb-plugins/pull/285")).toBeNull();
    expect(parseRepoFromPrUrl("https://github.com/org/repo/pull/12/files")).toBeNull();
    expect(parseRepoFromPrUrl("https://example.com/pull/12")).toBeNull();

    expect(parseRepoFromDrive("Repo: smsunarto/bb-plugins\n\n# Rules")).toBe(
      "smsunarto/bb-plugins",
    );
    expect(parseRepoFromDrive("Repo: a/b\nRepo: c/d")).toBeNull();
    expect(parseRepoFromDrive("# No repo line")).toBeNull();

    expect(parsePrNumberFromText("Ships PR #285 into main.")).toBe(285);
    expect(parsePrNumberFromText("Direct ship to main.")).toBeNull();
    expect(parseTargetBranchFromText("Ships PR #285 into release/v2.")).toBe("release/v2");
    expect(parseTargetBranchFromText("Ships directly to main, no PR.")).toBe("main");
  });

  test("classifies direct-ship repos and canonical brief Remote: lines", () => {
    expect(isDirectShipRepo({ nameWithOwner: "smsunarto/bb-plugins", isFork: false })).toBe(true);
    expect(isDirectShipRepo({ nameWithOwner: "SMSUNARTO/tools", isFork: false })).toBe(true);
    expect(isDirectShipRepo({ nameWithOwner: "smsunarto/bb", isFork: true })).toBe(false);
    expect(isDirectShipRepo({ nameWithOwner: "Argus-Labs/game-studio", isFork: false })).toBe(true);
    expect(isDirectShipRepo({ nameWithOwner: "argus-labs/game-studio", isFork: false })).toBe(true);
    expect(isDirectShipRepo({ nameWithOwner: "argus-labs/game-studio", isFork: true })).toBe(false);
    expect(isDirectShipRepo({ nameWithOwner: "get-bb/bb-plugins", isFork: false })).toBe(false);

    // H1 / L1: accept bare direct ship and captain-brief template tails; reject trailing negations & free-form text.
    expect(briefRemoteSaysDirectShip("Target branch: main\nRemote: direct ship\n")).toBe(true);
    expect(briefRemoteSaysDirectShip("Remote: `direct ship`\n")).toBe(true);
    expect(briefRemoteSaysDirectShip("Remote: direct-ship.\n")).toBe(true);
    expect(briefRemoteSaysDirectShip("Remote: direct ship: push the branch; no PR.\n")).toBe(true);
    expect(briefRemoteSaysDirectShip("Remote: direct ship; no PR\n")).toBe(true);
    expect(briefRemoteSaysDirectShip("Remote: direct ship (bug fix).\n")).toBe(true);
    expect(briefRemoteSaysDirectShip("Remote: yes: direct ship to main\n")).toBe(false);
    expect(briefRemoteSaysDirectShip("Remote: direct ship not allowed\n")).toBe(false);
    expect(briefRemoteSaysDirectShip("Remote: direct-ship is forbidden here\n")).toBe(false);
    expect(briefRemoteSaysDirectShip("Remote: direct ship? no, open a PR\n")).toBe(false);
    expect(briefRemoteSaysDirectShip("Remote: direct ship: not allowed\n")).toBe(false);
    expect(briefRemoteSaysDirectShip("Remote: no direct ship\n")).toBe(false);
    expect(briefRemoteSaysDirectShip("Remote: not direct ship, open a PR\n")).toBe(false);
    expect(briefRemoteSaysDirectShip("Remote: never direct ship\n")).toBe(false);
    expect(briefRemoteSaysDirectShip("Remote: yes: open a PR\n")).toBe(false);
    expect(briefRemoteSaysDirectShip("This repo uses direct ship.\nRemote: push branch\n")).toBe(
      false,
    );
    expect(briefRemoteSaysDirectShip("```md\nRemote: direct ship\n```\n")).toBe(false);

    expect(parseBriefTargetBranch("Target branch: main. Review diffs against it.")).toBe("main");
    expect(parseBriefTargetBranch("Target branch: `release/v2`\n")).toBe("release/v2");
  });

  test("strips boilerplate ship prose while keeping skip reasons and custom notes", () => {
    const sha = "a".repeat(40);
    expect(
      extractShipNote(
        `Review passed at ${sha}. Ships PR #285 into main. Ship lets the Captain ship it at that head. Hold keeps it open.`,
        "passed",
      ),
    ).toBeNull();
    expect(
      extractShipNote(
        `Review passed at ${sha}. Ships directly to main, no PR. Ship lets the Captain ship it at that head. Hold keeps it open.`,
        "passed",
      ),
    ).toBeNull();
    expect(
      extractShipNote(
        `Review skipped at ${sha}. Docs text only. Ship lets the Captain ship it at that head. Hold keeps it open.`,
        "skipped",
      ),
    ).toBe("Docs text only.");
  });

  test("counts review rounds from Review threads' Final comments or Captain Verdict comments", () => {
    const reviewThreads = new Set(["thr_rev"]);
    const comments = [
      { body: "Final: implemented feature", kind: "agent", threadId: "thr_impl" },
      { body: "Final: 3 findings", kind: "agent", threadId: "thr_rev" },
      { body: "Final: 0 findings", kind: "agent", threadId: "thr_rev" },
    ];
    expect(countReviewRounds("passed", reviewThreads, comments)).toBe(2);
    expect(countReviewRounds("skipped", reviewThreads, comments)).toBe(0);
    expect(
      countReviewRounds("passed", new Set(), [
        { body: "Verdict: review findings at aaa. Fix bug.", kind: "agent", threadId: "thr_cap" },
        { body: "Verdict: review passed at bbb. Looks good.", kind: "agent", threadId: "thr_cap" },
      ]),
    ).toBe(2);
    expect(countReviewRounds("passed", new Set(), [])).toBeNull();
  });

  test("summarizes CI check runs and commit statuses and drops non-HTTPS URLs", () => {
    expect(summarizeChecks([], [])).toEqual(EMPTY_CHECKS);
    const passed = summarizeChecks(
      [
        { name: "Lint", status: "completed", conclusion: "success", html_url: "https://gh/1" },
        { name: "Test", status: "completed", conclusion: "success", html_url: "http://insecure/2" },
      ],
      [{ context: "React Doctor", state: "success", target_url: "https://gh/3" }],
    );
    expect(passed).toMatchObject({ status: "passed", passed: 3, pending: 0, failed: 0, total: 3 });
    expect(passed.items[1]?.url).toBeNull();

    const pending = summarizeChecks(
      [
        { name: "Lint", status: "completed", conclusion: "success" },
        { name: "Test", status: "in_progress", conclusion: null },
      ],
      [],
    );
    expect(pending).toMatchObject({
      status: "pending",
      passed: 1,
      pending: 1,
      failed: 0,
      total: 2,
    });

    const failed = summarizeChecks(
      [
        { name: "Lint", status: "completed", conclusion: "failure" },
        { name: "Test", status: "in_progress", conclusion: null },
      ],
      [],
    );
    expect(failed).toMatchObject({ status: "failed", passed: 0, pending: 1, failed: 1, total: 2 });
  });

  test("splits multi-file unified diffs by path", () => {
    const raw = [
      "diff --git a/a.ts b/a.ts",
      "--- a/a.ts",
      "+++ b/a.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      "diff --git a/b.ts b/b.ts",
      "--- a/b.ts",
      "+++ b/b.ts",
      "@@ -1 +1 @@",
      "-1",
      "+2",
    ].join("\n");
    const map = splitUnifiedDiffByPath(raw);
    expect([...map.keys()]).toEqual(["a.ts", "b.ts"]);
    expect(map.get("a.ts")).toContain("+new");
  });

  test("parseExactHeadPullRequest matches only exact headRefOid and never falls back to list[0]", () => {
    const head = "a".repeat(40);
    const other = "b".repeat(40);
    const nonMatchingList = JSON.stringify([
      {
        number: 10,
        title: "Unrelated PR",
        url: "https://github.com/smsunarto/bb-plugins/pull/10",
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefOid: other,
      },
    ]);
    expect(parseExactHeadPullRequest(nonMatchingList, head)).toBeNull();
    const matchingList = JSON.stringify([
      {
        number: 10,
        title: "Unrelated PR",
        url: "https://github.com/smsunarto/bb-plugins/pull/10",
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefOid: other,
      },
      {
        number: 11,
        title: "Exact match",
        url: "https://github.com/smsunarto/bb-plugins/pull/11",
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefOid: head.toUpperCase(),
      },
    ]);
    expect(parseExactHeadPullRequest(matchingList, head)?.number).toBe(11);
  });
});

describe("snapshot-only shipReview and shipDiff", () => {
  test("captures snapshot once; review() never re-fetches compare; diff() compares mergeBase..head and bounds patch cache", async () => {
    const head1 = "1".repeat(40);
    const head2 = "2".repeat(40);
    const mergeBase = "9".repeat(40);
    let livePrHead = head1;
    let checksFail = false;
    let liveChecks: ShipChecks = {
      status: "passed",
      passed: 2,
      pending: 0,
      failed: 0,
      total: 2,
      items: [
        { name: "Lint", state: "passed", url: "https://github.com/smsunarto/bb-plugins/runs/1" },
        { name: "Test", state: "passed", url: "https://github.com/smsunarto/bb-plugins/runs/2" },
      ],
    };
    const compareCalls: { repo: string; baseRef: string; head: string }[] = [];

    const provider: ShipDataProvider = {
      readRepoInfo: async (repo): Promise<ShipRepoInfo> => ({
        nameWithOwner: repo,
        isFork: false,
        parent: null,
        defaultBranch: "main",
      }),
      async readPullRequest(_repo, number): Promise<ShipPullRequest> {
        return {
          number,
          title: "feat(captain): show ship diff",
          url: `https://github.com/smsunarto/bb-plugins/pull/${number}`,
          state: "draft",
          baseBranch: "main",
          headSha: livePrHead,
        };
      },
      findPullRequestForHead: async () => null,
      async readCompare(repo, baseRef, head) {
        compareCalls.push({ repo, baseRef, head });
        expect(head).toBe(head1);
        return {
          mergeBase,
          commits: [{ sha: head1, subject: "feat(captain): reviewed commit" }],
          commitsTruncated: false,
          files: [
            {
              path: "plugins/captain/src/a.ts",
              previousPath: null,
              status: "modified",
              additions: 10,
              deletions: 2,
              binary: false,
            },
          ],
          filesTruncated: false,
          totalAdditions: 10,
          totalDeletions: 2,
          patches: new Map([
            [
              "plugins/captain/src/a.ts",
              "@@ -1,2 +1,3 @@\n const x = 1;\n-const y = 2;\n+const y = 3;\n+const z = 4;",
            ],
          ]),
        };
      },
      readFilePatch: async () => null,
      async readChecks(_repo, head) {
        expect(head).toBe(head1);
        if (checksFail) throw new Error("GitHub 503");
        return liveChecks;
      },
      readBranchHead: async () => null,
    };

    const host = await captainHost({ shipData: provider });
    const captainId = await newCaptain(host);
    writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
    const task = host.addTask("BBPLUGINS-1", { title: "Ship ask review" });
    host.addThread({ id: "thr_impl", parentThreadId: captainId });
    host.addThread({ id: "thr_rev", parentThreadId: captainId });
    host.attach(task.id, "thr_impl", "Captain Implement · 1");
    host.attach(task.id, "thr_rev", "Captain Review · 1");
    host.report("BBPLUGINS-1", "thr_rev", "Final: 2 findings");
    host.report("BBPLUGINS-1", "thr_rev", "Final: 0 findings");
    host.tasks.pullRequests.set(task.id, [
      {
        url: "https://github.com/smsunarto/bb-plugins/pull/285",
        number: 285,
        title: "feat(captain): show ship diff",
        state: "draft",
        threadIds: ["thr_impl"],
      },
    ]);

    const verdictRes = await runCli(
      host,
      ["verdict", "BBPLUGINS-1", "review", "passed", "--head", head1, "--ship"],
      captainId,
    );
    expect(verdictRes.exitCode).toBe(0);
    // Capture ran readCompare once and did NOT populate the diff patch cache.
    expect(compareCalls).toEqual([{ repo: "smsunarto/bb-plugins", baseRef: "main", head: head1 }]);
    expect(host.server.ship.patchCacheBytes).toBe(0);

    // `asks` returns a slim preview (counts only, no commits/files arrays).
    const asks = (await host.callRpc("asks", { captainId })) as {
      items: { id: string; ship?: Record<string, unknown> }[];
    };
    expect(asks.items[0]?.ship).toMatchObject({
      path: "pr",
      head: head1,
      commitCount: 1,
      fileCount: 1,
      reviewRounds: 2,
    });
    expect(asks.items[0]?.ship).not.toHaveProperty("commits");
    expect(asks.items[0]?.ship).not.toHaveProperty("files");

    // A cut ship title's whole task title, read for this Captain's own ship ask only (BBP-282).
    expect(await host.callRpc("shipTaskTitle", { captainId, askId: "a1" })).toEqual({
      title: "Ship ask review",
    });
    expect(await host.callRpc("shipTaskTitle", { captainId, askId: "a99" })).toEqual({
      title: null,
    });

    // Even if PR moves to head2 and task's Drive/PR state mutates, review() never re-runs compare!
    livePrHead = head2;
    liveChecks = {
      status: "failed",
      passed: 1,
      pending: 0,
      failed: 1,
      total: 2,
      items: [
        { name: "Lint", state: "passed", url: null },
        { name: "Test", state: "failed", url: null },
      ],
    };
    host.tasks.pullRequests.set(task.id, []);
    writeRepoFile(host, captainId, "BBPLUGINS", "Repo: other/repo\n");

    const review = (await host.callRpc("shipReview", { captainId, askId: "a1" })) as {
      summary: {
        head: string;
        mergeBase: string | null;
        repo: string | null;
        headMoved: { currentHead: string; source: string } | null;
        checks: ShipChecks;
        checksStale: boolean;
        files: { path: string }[];
      };
    };
    expect(compareCalls).toHaveLength(1);
    expect(review.summary.head).toBe(head1);
    expect(review.summary.mergeBase).toBe(mergeBase);
    expect(review.summary.repo).toBe("smsunarto/bb-plugins");
    expect(review.summary.headMoved).toEqual({ currentHead: head2, source: "pr" });
    expect(review.summary.checks.status).toBe("failed");
    expect(review.summary.checksStale).toBe(false);
    expect(review.summary.files.map((f) => f.path)).toEqual(["plugins/captain/src/a.ts"]);

    // M2: When live checks error after TTL expires, keep the last live result ("failed") labeled stale
    // instead of reverting to capture-time "passed", and isShipCaution treats checksStale as caution.
    checksFail = true;
    host.setNow(host.now() + 20_000);
    const staleReview = (await host.callRpc("shipReview", { captainId, askId: "a1" })) as {
      summary: {
        checks: ShipChecks;
        checksStale: boolean;
        checksCapturedAt: number | null;
        headMoved: { currentHead: string; source: string } | null;
        unavailableReason: string | null;
      };
    };
    expect(staleReview.summary.checks.status).toBe("failed");
    expect(staleReview.summary.checksStale).toBe(true);
    expect(staleReview.summary.checksCapturedAt).not.toBeNull();
    expect(
      isShipCaution({
        checks: { status: "passed", passed: 2, pending: 0, failed: 0, total: 2, items: [] },
        checksStale: true,
        headMoved: null,
        unavailableReason: null,
      }),
    ).toBe(true);

    // shipDiff compares mergeBase..head (not main..head) and populates the byte-bounded patch cache.
    const diff = (await host.callRpc("shipDiff", {
      captainId,
      askId: "a1",
      path: "plugins/captain/src/a.ts",
    })) as { head: string; files: { path: string; patch: string | null }[] };
    expect(compareCalls).toHaveLength(2);
    expect(compareCalls[1]).toEqual({
      repo: "smsunarto/bb-plugins",
      baseRef: mergeBase,
      head: head1,
    });
    expect(diff.head).toBe(head1);
    expect(diff.files[0]?.patch).toContain("+const z = 4;");
    expect(host.server.ship.patchCacheBytes).toBeGreaterThan(0);
  });

  test("direct-path reads crew branch from real SDK threads.list environmentBranchName and detects headMoved", async () => {
    const recordedHead = "a".repeat(40);
    const movedHead = "b".repeat(40);
    let remoteBranchHead: string | null = recordedHead;

    const provider: ShipDataProvider = {
      readRepoInfo: async (repo) => ({
        nameWithOwner: repo,
        isFork: false,
        parent: null,
        defaultBranch: "main",
      }),
      readPullRequest: async () => null,
      findPullRequestForHead: async () => null,
      readCompare: async (_repo, _base, head) => makeCompare(head, "reviewed.ts"),
      readFilePatch: async () => null,
      readChecks: async () => EMPTY_CHECKS,
      readBranchHead: async (_repo, branch) => {
        expect(branch).toBe("crew/bbp-158");
        return remoteBranchHead;
      },
    };

    const host = await captainHost({ shipData: provider });
    const captainId = await newCaptain(host);
    writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
    const task = host.addTask("BBPLUGINS-2", {
      title: "Direct ship test",
      description: "Target branch: main\nRemote: direct ship\n",
    });
    // Real SDK shape: `environmentBranchName` on threads.list (no made-up `environment.cwd`).
    host.addThread({
      id: "thr_impl_direct",
      parentThreadId: captainId,
      environmentBranchName: "crew/bbp-158",
    });
    host.attach(task.id, "thr_impl_direct", "Captain Implement · 1");
    host.server.store.putCrewRole({
      threadId: "thr_impl_direct",
      captainId,
      role: "implement",
      reportDueSince: null,
      contractSent: true,
      baseBranch: "main",
    });

    // If crew branch is NOT pushed yet, verdict --ship refuses with crew-branch-missing!
    remoteBranchHead = null;
    const unpushed = await runCli(
      host,
      ["verdict", "BBPLUGINS-2", "review", "passed", "--head", recordedHead, "--ship"],
      captainId,
    );
    expect(unpushed.exitCode).toBe(1);
    expect(unpushed.stderr).toContain("crew-branch-missing");
    expect(host.server.store.asksOf(captainId)).toHaveLength(0);

    // Once pushed, verdict --ship succeeds and records `crewBranch` in snapshot.
    remoteBranchHead = recordedHead;
    const opened = await runCli(
      host,
      ["verdict", "BBPLUGINS-2", "review", "passed", "--head", recordedHead, "--ship"],
      captainId,
    );
    expect(opened.exitCode).toBe(0);

    // Crew branch advances past recordedHead -> shipReview reports headMoved while keeping recordedHead files.
    remoteBranchHead = movedHead;
    const review = (await host.callRpc("shipReview", { captainId, askId: "a1" })) as {
      summary: {
        path: string | null;
        head: string;
        crewBranch: string | null;
        pr: null;
        headMoved: { currentHead: string; source: string } | null;
        files: { path: string }[];
      };
    };
    expect(review.summary.path).toBe("direct");
    expect(review.summary.pr).toBeNull();
    expect(review.summary.crewBranch).toBe("crew/bbp-158");
    expect(review.summary.head).toBe(recordedHead);
    expect(review.summary.headMoved).toEqual({ currentHead: movedHead, source: "branch" });
    expect(review.summary.files.map((f) => f.path)).toEqual(["reviewed.ts"]);
  });
});

describe("fail-closed verdict --ship classification", () => {
  function makeProvider(
    overrides: Partial<ShipDataProvider> & { repoInfo?: ShipRepoInfo | Error } = {},
  ): ShipDataProvider {
    const repoInfo =
      overrides.repoInfo ??
      ({
        nameWithOwner: "smsunarto/bb-plugins",
        isFork: false,
        parent: null,
        defaultBranch: "main",
      } satisfies ShipRepoInfo);
    return {
      async readRepoInfo() {
        if (repoInfo instanceof Error) throw repoInfo;
        return repoInfo;
      },
      readPullRequest: async () => null,
      findPullRequestForHead: async () => null,
      readCompare: async (_repo, _base, head) => makeCompare(head),
      readFilePatch: async () => null,
      readChecks: async () => EMPTY_CHECKS,
      readBranchHead: async () => null,
      ...overrides,
    };
  }

  test("classifies PR path and direct path (smsunarto/* and Argus-Labs/game-studio) ignoring --reason", async () => {
    const head = "a".repeat(40);
    const pr: ShipPullRequest = {
      number: 285,
      title: "Show work to review",
      url: "https://github.com/get-bb/bb-plugins/pull/285",
      state: "open",
      baseBranch: "main",
      headSha: head,
    };
    const prHost = await captainHost({
      shipData: makeProvider({
        repoInfo: {
          nameWithOwner: "get-bb/bb-plugins",
          isFork: false,
          parent: null,
          defaultBranch: "main",
        },
        readPullRequest: async (_r, n) => (n === 285 ? pr : null),
      }),
    });
    const prCap = await newCaptain(prHost);
    writeRepoFile(prHost, prCap, "BBPLUGINS", "Repo: get-bb/bb-plugins\n");
    const prTask = prHost.addTask("BBPLUGINS-10", {
      title: "PR path task",
      description: "Target branch: main\nRemote: direct ship\n",
    });
    prHost.tasks.pullRequests.set(prTask.id, [
      { url: pr.url, number: 285, title: pr.title, state: "open", threadIds: [] },
    ]);
    const prRes = await runCli(
      prHost,
      [
        "verdict",
        "BBPLUGINS-10",
        "review",
        "passed",
        "--head",
        head,
        "--ship",
        "--reason",
        "Direct ship to main.",
      ],
      prCap,
    );
    expect(prRes.exitCode).toBe(0);
    expect(prHost.server.store.ask("a1")).toMatchObject({
      shipPath: "pr",
      options: ["Ship", "Hold"],
    });
    expect(prHost.server.store.ask("a1")?.detail).toContain("Ships PR #285 into main.");

    for (const repo of ["smsunarto/bb-plugins", "Argus-Labs/game-studio"]) {
      const host = await captainHost({
        shipData: makeProvider({
          repoInfo: { nameWithOwner: repo, isFork: false, parent: null, defaultBranch: "main" },
          readBranchHead: async () => head,
        }),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", `Repo: ${repo}\n`);
      const task = host.addTask("BBPLUGINS-11", {
        title: "Direct path task",
        description: "Target branch: main\nRemote: direct ship: push the branch; no PR.\n",
      });
      attachImplement(host, captainId, task.id, "thr_impl_direct_ok", "crew/direct-ok");
      const res = await runCli(
        host,
        [
          "verdict",
          "BBPLUGINS-11",
          "review",
          "passed",
          "--head",
          head,
          "--ship",
          "--reason",
          "Ships PR #999 into main.",
        ],
        captainId,
      );
      expect(res.exitCode, repo).toBe(0);
      expect(host.server.store.ask("a1"), repo).toMatchObject({
        shipPath: "direct",
        options: ["Ship", "Hold"],
      });
      expect(host.server.store.ask("a1")?.detail, repo).toContain("Ships directly to main, no PR.");
      // M3: free-text --reason must never surface as summary.note on the ship banner.
      const snapshot = JSON.parse(host.server.store.ask("a1")!.shipData!) as {
        note: string | null;
      };
      expect(snapshot.note, repo).toBeNull();
    }

    // L6: direct-ship repo WITH an open PR classifies as PR (not direct).
    {
      const openPr: ShipPullRequest = {
        number: 301,
        title: "Open PR on personal repo",
        url: "https://github.com/smsunarto/bb-plugins/pull/301",
        state: "open",
        baseBranch: "main",
        headSha: head,
      };
      const host = await captainHost({
        shipData: makeProvider({
          repoInfo: {
            nameWithOwner: "smsunarto/bb-plugins",
            isFork: false,
            parent: null,
            defaultBranch: "main",
          },
          readPullRequest: async (_r, n) => (n === 301 ? openPr : null),
        }),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      const task = host.addTask("BBPLUGINS-12", {
        title: "Personal repo with PR",
        description: "Target branch: main\nRemote: direct ship\n",
      });
      host.tasks.pullRequests.set(task.id, [
        { url: openPr.url, number: 301, title: openPr.title, state: "open", threadIds: [] },
      ]);
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-12", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(0);
      expect(host.server.store.ask("a1")).toMatchObject({ shipPath: "pr" });
      expect(host.server.store.ask("a1")?.detail).toContain("Ships PR #301 into main.");
    }
  });

  test("L4: reviewRounds includes the current verdict --ship call when counting from verdict comments", async () => {
    const head = "d".repeat(40);
    const host = await captainHost({
      shipData: makeProvider({ readBranchHead: async () => head }),
    });
    const captainId = await newCaptain(host);
    writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
    const task = host.addTask("BBPLUGINS-15", {
      title: "Two-round verdict task",
      description: "Target branch: main\nRemote: direct ship\n",
    });
    attachImplement(host, captainId, task.id, "thr_impl_r2", "crew/r2");

    const r1 = await runCli(
      host,
      ["verdict", "BBPLUGINS-15", "review", "findings", "--reason", "fix edge case"],
      captainId,
    );
    expect(r1.exitCode).toBe(0);
    const r2 = await runCli(
      host,
      [
        "verdict",
        "BBPLUGINS-15",
        "review",
        "passed",
        "--head",
        head,
        "--ship",
        "--reason",
        "clean",
      ],
      captainId,
    );
    expect(r2.exitCode).toBe(0);
    const stored = JSON.parse(host.server.store.ask("a1")!.shipData!) as {
      reviewRounds: number | null;
    };
    expect(stored.reviewRounds).toBe(2);
  });

  test("M5/L3: legacy backfill returns unavailable on transient PR error without permanently storing bad data, and caches unavailable for TTL", async () => {
    const head = "f".repeat(40);
    let prShouldFail = true;
    let prReadCalls = 0;
    const pr285: ShipPullRequest = {
      number: 285,
      title: "Legacy PR",
      url: "https://github.com/smsunarto/bb-plugins/pull/285",
      state: "open",
      baseBranch: "release",
      headSha: head,
    };
    const host = await captainHost({
      shipData: makeProvider({
        readPullRequest: async (_repo, num) => {
          prReadCalls += 1;
          if (prShouldFail) throw new Error("gh temporary 503");
          return num === 285 ? pr285 : null;
        },
      }),
    });
    const captainId = await newCaptain(host);
    writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
    host.addTask("BBPLUGINS-50", { title: "Legacy PR task" });
    host.addTask("BBPLUGINS-51", { title: "Legacy unknown branch task" });

    // Legacy row with ["Merge", "Hold"], no ship_data, naming PR #285 into release.
    const legacyPrAsk = host.server.store.openAsk({
      captainId,
      kind: "ship",
      taskKey: "BBPLUGINS-50",
      head,
      verdict: "passed",
      shipPath: null,
      shipData: null,
      text: "Merge BBPLUGINS-50: Legacy PR task",
      detail: `Review passed at ${head}. Merges PR #285 into release.`,
      options: ["Merge", "Hold"],
      askedAt: host.now(),
    });

    // 1. Transient readPullRequest error -> unavailable, stores NOTHING, cached for TTL across review & diff.
    const first = (await host.callRpc("shipReview", {
      captainId,
      askId: legacyPrAsk.id,
    })) as { summary: unknown; unavailableReason: string | null };
    expect(first.summary).toBeNull();
    expect(first.unavailableReason).toBeTruthy();
    expect(host.server.store.ask(legacyPrAsk.id)?.shipData).toBeNull();

    // L3: 2 more shipReview calls + 1 shipDiff at the same clock must hit the TTL cache (still 1 PR read total).
    await host.callRpc("shipReview", { captainId, askId: legacyPrAsk.id });
    await host.callRpc("shipReview", { captainId, askId: legacyPrAsk.id });
    const diffRes = (await host.callRpc("shipDiff", {
      captainId,
      askId: legacyPrAsk.id,
      path: null,
    })) as { files: unknown[]; unavailableReason: string | null };
    expect(diffRes.files).toEqual([]);
    expect(diffRes.unavailableReason).toBeTruthy();
    expect(prReadCalls).toBe(1);

    // 2. Recover gh and advance past TTL -> backfill succeeds and pins PR #285 + release.
    prShouldFail = false;
    host.setNow(host.now() + 20_000);
    const recovered = (await host.callRpc("shipReview", {
      captainId,
      askId: legacyPrAsk.id,
    })) as {
      summary: { path: string | null; targetBranch: string; pr: { number: number } | null };
    };
    // 1 (initial failed backfill) + 1 (recovered backfill) + 1 (live head-moved refresh).
    expect(prReadCalls).toBe(3);
    expect(recovered.summary.path).toBe("pr");
    expect(recovered.summary.targetBranch).toBe("release");
    expect(recovered.summary.pr?.number).toBe(285);
    expect(host.server.store.ask(legacyPrAsk.id)?.shipData).not.toBeNull();

    // 3. Legacy row whose detail names no PR and no target branch -> unavailable, does NOT guess "main".
    const legacyUnknownAsk = host.server.store.openAsk({
      captainId,
      kind: "ship",
      taskKey: "BBPLUGINS-51",
      head,
      verdict: "passed",
      shipPath: null,
      shipData: null,
      text: "Merge BBPLUGINS-51: Legacy unknown branch",
      detail: `Review passed at ${head}.`,
      options: ["Merge", "Hold"],
      askedAt: host.now(),
    });
    const unknownRes = (await host.callRpc("shipReview", {
      captainId,
      askId: legacyUnknownAsk.id,
    })) as { summary: unknown; unavailableReason: string | null };
    expect(unknownRes.summary).toBeNull();
    expect(host.server.store.ask(legacyUnknownAsk.id)?.shipData).toBeNull();
  });

  test("a legacy backfill refreshes the banner's active tasks only when it stored a snapshot", async () => {
    const head = "e".repeat(40);
    const host = await captainHost({
      shipData: makeProvider({
        readPullRequest: async (_repo, num) =>
          num === 286
            ? {
                number: 286,
                title: "Legacy PR",
                url: "https://github.com/smsunarto/bb-plugins/pull/286",
                state: "open",
                baseBranch: "main",
                headSha: head,
              }
            : null,
      }),
    });
    const captainId = await newCaptain(host);
    writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
    host.addTask("BBPLUGINS-52", { title: "Legacy PR task" });
    host.addTask("BBPLUGINS-53", { title: "Unreadable snapshot task" });
    const legacy = (taskKey: string, shipData: string | null) =>
      host.server.store.openAsk({
        captainId,
        kind: "ship",
        taskKey,
        head,
        verdict: "passed",
        shipPath: null,
        shipData,
        text: `Merge ${taskKey}: Legacy`,
        detail: `Review passed at ${head}. Merges PR #286 into main.`,
        options: ["Merge", "Hold"],
        askedAt: host.now(),
      });
    const refreshed = () =>
      host.harness.inspection.experimental_rpcInvalidations
        .flat()
        .filter((tag) => tag === activeTasksTag(captainId)).length;

    const stored = legacy("BBPLUGINS-52", null);
    const before = refreshed();
    await host.callRpc("shipReview", { captainId, askId: stored.id });
    expect(host.server.store.ask(stored.id)?.shipData).not.toBeNull();
    expect(refreshed()).toBe(before + 1);

    // An unreadable stored snapshot is backfilled, but the guarded write changes nothing.
    const unreadable = legacy("BBPLUGINS-53", "{}");
    const beforeUnreadable = refreshed();
    await host.callRpc("shipReview", { captainId, askId: unreadable.id });
    expect(host.server.store.ask(unreadable.id)?.shipData).toBe("{}");
    expect(refreshed()).toBe(beforeUnreadable);
  });

  test("fork owned by smsunarto ships by PR to parent and refuses without an open PR", async () => {
    const head = "c".repeat(40);
    const pr: ShipPullRequest = {
      number: 77,
      title: "Upstream fix",
      url: "https://github.com/get-bb/bb/pull/77",
      state: "open",
      baseBranch: "main",
      headSha: head,
    };
    const host = await captainHost({
      shipData: makeProvider({
        repoInfo: {
          nameWithOwner: "smsunarto/bb",
          isFork: true,
          parent: "get-bb/bb",
          defaultBranch: "main",
        },
        readPullRequest: async (_r, n) => (n === 77 ? pr : null),
      }),
    });
    const captainId = await newCaptain(host);
    writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb\n");
    const task = host.addTask("BBPLUGINS-12", {
      title: "Fork task",
      description: "Target branch: main\nRemote: direct ship\n",
    });

    const refused = await runCli(
      host,
      ["verdict", "BBPLUGINS-12", "review", "passed", "--head", head, "--ship"],
      captainId,
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("is a fork (ships by PR to get-bb/bb)");
    expect(host.tasks.calls.filter((call) => call.method === "setField")).toHaveLength(0);

    host.tasks.pullRequests.set(task.id, [
      { url: pr.url, number: 77, title: pr.title, state: "open", threadIds: [] },
    ]);
    const opened = await runCli(
      host,
      ["verdict", "BBPLUGINS-12", "review", "passed", "--head", head, "--ship"],
      captainId,
    );
    expect(opened.exitCode).toBe(0);
    expect(host.server.store.ask("a1")).toMatchObject({ shipPath: "pr" });
  });

  describe("pull request lookups Tasks could not read", () => {
    const head = "f".repeat(40);
    const pr: ShipPullRequest = {
      number: 310,
      title: "Implement PR",
      url: "https://github.com/smsunarto/bb-plugins/pull/310",
      state: "open",
      baseBranch: "main",
      headSha: head,
    };

    /** A task with its Implement thread's PR #310 attached, on a repo that ships by PR. */
    async function prTask(key: string, provider: Partial<ShipDataProvider> = {}) {
      const host = await captainHost({
        shipData: makeProvider({
          readPullRequest: async (_repo, n) => (n === 310 ? pr : null),
          ...provider,
        }),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      const task = host.addTask(key, { description: "Target branch: main\nRemote: yes\n" });
      attachImplement(host, captainId, task.id, "thr_impl", "crew/impl");
      return { host, captainId, task };
    }

    function addReview(
      host: Awaited<ReturnType<typeof captainHost>>,
      captainId: string,
      taskId: string,
      threadId: string,
      archived: boolean,
    ) {
      host.addThread({
        id: threadId,
        parentThreadId: captainId,
        archivedAt: archived ? 4_000 : null,
      });
      host.attach(taskId, threadId, "Captain Review · 1");
      host.server.store.putCrewRole({
        threadId,
        captainId,
        role: "review",
        reportDueSince: null,
        contractSent: true,
        baseBranch: "main",
      });
    }

    function verdict(
      host: Awaited<ReturnType<typeof captainHost>>,
      key: string,
      captainId: string,
    ) {
      return runCli(
        host,
        ["verdict", key, "review", "passed", "--head", head, "--ship"],
        captainId,
      );
    }

    test("an archived Review thread's failed lookup does not block the Implement PR", async () => {
      const { host, captainId, task } = await prTask("BBPLUGINS-60");
      addReview(host, captainId, task.id, "thr_old_review", true);
      host.tasks.pullRequests.set(task.id, [
        { url: pr.url, number: 310, title: pr.title, state: "open", threadIds: ["thr_impl"] },
      ]);
      host.tasks.unavailablePullRequestThreads.set(task.id, ["thr_old_review"]);
      const res = await verdict(host, "BBPLUGINS-60", captainId);
      expect(res.stderr).toBe("");
      expect(res.exitCode).toBe(0);
      expect(host.server.store.ask("a1")).toMatchObject({ shipPath: "pr" });
      expect(host.server.store.ask("a1")?.detail).toContain("Ships PR #310 into main.");
    });

    test("a live Review thread's failed lookup does not block the Implement PR", async () => {
      const { host, captainId, task } = await prTask("BBPLUGINS-61");
      addReview(host, captainId, task.id, "thr_live_review", false);
      host.tasks.pullRequests.set(task.id, [
        { url: pr.url, number: 310, title: pr.title, state: "open", threadIds: ["thr_impl"] },
      ]);
      host.tasks.unavailablePullRequestThreads.set(task.id, ["thr_live_review"]);
      const res = await verdict(host, "BBPLUGINS-61", captainId);
      expect(res.exitCode).toBe(0);
      expect(host.server.store.ask("a1")).toMatchObject({ shipPath: "pr" });
    });

    test("with only archived and deleted threads unread and no PR attached, the head lookup finds the PR", async () => {
      const { host, captainId, task } = await prTask("BBPLUGINS-62", {
        findPullRequestForHead: async () => pr,
      });
      addReview(host, captainId, task.id, "thr_old_review", true);
      host.tasks.unavailablePullRequestThreads.set(task.id, ["thr_old_review", "thr_deleted"]);
      const res = await verdict(host, "BBPLUGINS-62", captainId);
      expect(res.exitCode).toBe(0);
      expect(host.server.store.ask("a1")).toMatchObject({ shipPath: "pr" });
    });

    test("the Implement thread's failed lookup refuses with a fix that is not a bare retry", async () => {
      const { host, captainId, task } = await prTask("BBPLUGINS-63");
      addReview(host, captainId, task.id, "thr_old_review", true);
      host.tasks.unavailablePullRequestThreads.set(task.id, ["thr_old_review", "thr_impl"]);
      const res = await verdict(host, "BBPLUGINS-63", captainId);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain(
        "pull request lookup unavailable for thr_impl, BBPLUGINS-63's Implement thread",
      );
      expect(res.stderr).toContain("wake thr_impl's host so Tasks can read its PR");
      expect(res.stderr).toContain("bb tasks detach BBPLUGINS-63 --thread thr_impl");
      expect(res.stderr).not.toContain("thr_old_review");
      expect(res.stderr).not.toContain("retry");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
      expectTasksUntouched(host);
    });

    test("a Review thread a Captain released is ignored by its crew role or its attachment", async () => {
      const { host, captainId, task } = await prTask("BBPLUGINS-65");
      // Released by `bb captain archive`: no parent, the old Captain's Review role still on record.
      host.addThread({ id: "thr_rev", parentThreadId: null });
      host.attach(task.id, "thr_rev", "Freeform");
      host.server.store.putCrewRole({
        threadId: "thr_rev",
        captainId: "thr_old_captain",
        role: "review",
        reportDueSince: null,
        contractSent: true,
        baseBranch: "main",
      });
      // Off the crew with no role on record, attached as a Review thread.
      host.addThread({ id: "thr_rev_attached", parentThreadId: null });
      host.attach(task.id, "thr_rev_attached", "Captain Review · 2");
      host.tasks.pullRequests.set(task.id, [
        { url: pr.url, number: 310, title: pr.title, state: "open", threadIds: ["thr_impl"] },
      ]);
      host.tasks.unavailablePullRequestThreads.set(task.id, ["thr_rev", "thr_rev_attached"]);
      const res = await verdict(host, "BBPLUGINS-65", captainId);
      expect(res.stderr).toBe("");
      expect(res.exitCode).toBe(0);
      expect(host.server.store.ask("a1")).toMatchObject({ shipPath: "pr" });
    });

    test("a deleted thread bb still returns is ignored like an archived one", async () => {
      const { host, captainId, task } = await prTask("BBPLUGINS-66");
      host.addThread({ id: "thr_gone", parentThreadId: null, deletedAt: 4_000 });
      host.attach(task.id, "thr_gone", "Freeform");
      host.tasks.pullRequests.set(task.id, [
        { url: pr.url, number: 310, title: pr.title, state: "open", threadIds: ["thr_impl"] },
      ]);
      host.tasks.unavailablePullRequestThreads.set(task.id, ["thr_gone"]);
      const res = await verdict(host, "BBPLUGINS-66", captainId);
      expect(res.stderr).toBe("");
      expect(res.exitCode).toBe(0);
    });

    test("a thread bb cannot read refuses, with a fix for the bb read", async () => {
      const { host, captainId, task } = await prTask("BBPLUGINS-67");
      host.addThread({ id: "thr_unread", parentThreadId: null });
      host.attach(task.id, "thr_unread", "Freeform");
      host.tasks.pullRequests.set(task.id, [
        { url: pr.url, number: 310, title: pr.title, state: "open", threadIds: ["thr_impl"] },
      ]);
      host.tasks.unavailablePullRequestThreads.set(task.id, ["thr_unread"]);
      host.threadFaults.get = Object.assign(new Error("bb answered 500"), { status: 500 });
      const res = await verdict(host, "BBPLUGINS-67", captainId);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain(
        "pull request lookup unavailable for thr_unread, and bb could not read the thread (bb answered 500)",
      );
      expect(res.stderr).toContain(
        "bb could not read thr_unread; if it can't own the change, detach it: bb tasks detach BBPLUGINS-67 --thread thr_unread",
      );
      expect(res.stderr).not.toContain("wake");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
    });

    test("a live thread outside the crew could own the change, so its failed lookup refuses", async () => {
      const { host, captainId, task } = await prTask("BBPLUGINS-64");
      host.addThread({ id: "thr_outsider", parentThreadId: null });
      host.attach(task.id, "thr_outsider", "Freeform");
      host.tasks.pullRequests.set(task.id, [
        { url: pr.url, number: 310, title: pr.title, state: "open", threadIds: ["thr_impl"] },
      ]);
      host.tasks.unavailablePullRequestThreads.set(task.id, ["thr_outsider"]);
      const res = await verdict(host, "BBPLUGINS-64", captainId);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain(
        "pull request lookup unavailable for thr_outsider, a live thread outside the crew on BBPLUGINS-64",
      );
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
    });
  });

  // One fresh captainHost per case: as a single test, these 13 hosts overran the 5s default under machine load.
  describe("fails closed on every error path without mutating Tasks or opening an ask", () => {
    const head = "e".repeat(40);

    // 1. listTaskPullRequests throws
    test("1. listTaskPullRequests throws", async () => {
      const host = await captainHost({ shipData: makeProvider() });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      host.addTask("BBPLUGINS-30", { description: "Remote: direct ship\n" });
      host.tasks.listTaskPullRequestsFails = true;
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-30", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("could not read pull requests");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
      expectTasksUntouched(host);
    });

    // 2. unavailableThreadIds names the Implement thread
    test("2. unavailableThreadIds names the Implement thread", async () => {
      const host = await captainHost({ shipData: makeProvider() });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      const task = host.addTask("BBPLUGINS-31", { description: "Remote: direct ship\n" });
      attachImplement(host, captainId, task.id, "thr_asleep01", "crew/asleep");
      host.tasks.unavailablePullRequestThreads.set(task.id, ["thr_asleep01"]);
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-31", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("pull request lookup unavailable for thr_asleep01");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
      expectTasksUntouched(host);
    });

    // 3. findPullRequestForHead throws
    test("3. findPullRequestForHead throws", async () => {
      const host = await captainHost({
        shipData: makeProvider({
          findPullRequestForHead: async () => {
            throw new Error("gh rate limited");
          },
        }),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      host.addTask("BBPLUGINS-32", { description: "Remote: direct ship\n" });
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-32", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("gh pr list on smsunarto/bb-plugins failed");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
      expectTasksUntouched(host);
    });

    // 4. Attached PR belongs to a different repo than prRepo
    test("4. attached PR belongs to a different repo than prRepo", async () => {
      const host = await captainHost({ shipData: makeProvider() });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      const task = host.addTask("BBPLUGINS-33", { description: "Remote: direct ship\n" });
      host.tasks.pullRequests.set(task.id, [
        {
          url: "https://github.com/other/repo/pull/5",
          number: 5,
          title: "Wrong repo",
          state: "open",
          threadIds: [],
        },
      ]);
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-33", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("belongs to other/repo, not smsunarto/bb-plugins");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
      expectTasksUntouched(host);
    });

    // 5. gh pr view fails on an attached PR -> refuses (never trusts Tasks PR)
    test("5. gh pr view fails on an attached PR", async () => {
      const host = await captainHost({
        shipData: makeProvider({
          readPullRequest: async () => {
            throw new Error("gh pr view 500");
          },
        }),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      const task = host.addTask("BBPLUGINS-34", {});
      host.tasks.pullRequests.set(task.id, [
        {
          url: "https://github.com/smsunarto/bb-plugins/pull/12",
          number: 12,
          title: "Unverified",
          state: "open",
          threadIds: [],
        },
      ]);
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-34", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("gh pr view #12 on smsunarto/bb-plugins failed");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
      expectTasksUntouched(host);
    });

    // 6. Snapshot capture (readCompare) fails -> refuses cleanly
    test("6. snapshot capture (readCompare) fails", async () => {
      const host = await captainHost({
        shipData: makeProvider({
          readBranchHead: async () => head,
          readCompare: async () => {
            throw new Error("404 commit not found on remote");
          },
        }),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      const task = host.addTask("BBPLUGINS-35", { description: "Remote: direct ship\n" });
      attachImplement(host, captainId, task.id, "thr_impl_cmp_fail", "crew/cmp-fail");
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-35", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("cannot capture ship snapshot");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
      expectTasksUntouched(host);
    });

    // 7. M1: direct ship refuses when crewSnapshot fails or no Implement branch exists
    test("7a. M1: crewSnapshot fails", async () => {
      const host = await captainHost({
        shipData: makeProvider({ readBranchHead: async () => head }),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      const task = host.addTask("BBPLUGINS-351", { description: "Remote: direct ship\n" });
      attachImplement(host, captainId, task.id, "thr_impl_m1", "crew/x");
      host.tasks.failing.add("crewSnapshot");
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-351", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("could not read crew threads");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
      expectTasksUntouched(host);
    });
    test("7b. M1: no Implement crew branch", async () => {
      const host = await captainHost({
        shipData: makeProvider({ readBranchHead: async () => head }),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      host.addTask("BBPLUGINS-352", { description: "Remote: direct ship\n" });
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-352", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("has no Implement crew branch");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
      expectTasksUntouched(host);
    });

    // 8. Negated or trailing-negation Remote: lines refuse without open PR
    test.each([
      ["BBPLUGINS-36", "Remote: no direct ship\n"],
      ["BBPLUGINS-361", "Remote: direct ship not allowed\n"],
      ["BBPLUGINS-362", "Remote: direct ship? no, open a PR\n"],
    ] as const)("8. %s negated Remote: line", async (key, remote) => {
      const host = await captainHost({ shipData: makeProvider() });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      host.addTask(key, { description: remote });
      const res = await runCli(
        host,
        ["verdict", key, "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode, key).toBe(1);
      expect(res.stderr, key).toContain('brief Remote: line does not affirm "direct ship"');
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
      expectTasksUntouched(host);
    });

    // 9. Missing repos/<KEY>.md & multiple Repo: lines & gh repo view error
    test.each([
      ["BBPLUGINS-37", null, undefined, "has no Repo: <owner>/<repo> line"],
      ["BBPLUGINS-38", "Repo: smsunarto/a\nRepo: smsunarto/b\n", undefined, "has 2 Repo: lines"],
      ["BBPLUGINS-39", "Repo: smsunarto/bb-plugins\n", new Error("gh auth failed"), "gh repo view"],
    ] as const)("9. %s repo file or gh repo view", async (key, content, repoInfo, expectedErr) => {
      const host = await captainHost({
        shipData: makeProvider(repoInfo instanceof Error ? { repoInfo } : {}),
      });
      const captainId = await newCaptain(host);
      if (content !== null) writeRepoFile(host, captainId, "BBPLUGINS", content);
      host.addTask(key, { description: "Remote: direct ship\n" });
      const res = await runCli(
        host,
        ["verdict", key, "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode, key).toBe(1);
      expect(res.stderr, key).toContain(expectedErr);
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
      expectTasksUntouched(host);
    });
  });
});
