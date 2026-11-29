import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { ShipChecks, ShipPullRequest } from "../contract/ship.ts";
import {
  briefRemoteSaysDirectShip,
  countReviewRounds,
  EMPTY_CHECKS,
  extractShipNote,
  isDirectShipRepo,
  parseBriefTargetBranch,
  parsePrNumberFromText,
  parseRepoFromDrive,
  parseRepoFromPrUrl,
  parseTargetBranchFromText,
  readLocalGitCompare,
  splitUnifiedDiffByPath,
  summarizeChecks,
  type CompareData,
  type ShipDataProvider,
  type ShipRepoInfo,
} from "./ship-data.ts";
import { captainHost, newCaptain } from "./test-host.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function runCli(host: Awaited<ReturnType<typeof captainHost>>, args: string[], threadId: string) {
  return host.harness.behavior.runCli(args, { threadId });
}

describe("ship-data pure parsers", () => {
  test("parses repo and PR number from GitHub PR URLs and Drive repos/*.md", () => {
    expect(parseRepoFromPrUrl("https://github.com/smsunarto/bb-plugins/pull/285")).toEqual({
      repo: "smsunarto/bb-plugins",
      number: 285,
    });
    expect(parseRepoFromPrUrl("https://github.com/org/repo/pull/12/files")).toEqual({
      repo: "org/repo",
      number: 12,
    });
    expect(parseRepoFromPrUrl("https://example.com/pull/12")).toBeNull();

    expect(parseRepoFromDrive("Repo: smsunarto/bb-plugins\n\n# Rules")).toBe(
      "smsunarto/bb-plugins",
    );
    expect(parseRepoFromDrive("Repo: a/b\nRepo: c/d")).toBeNull();
    expect(parseRepoFromDrive("# No repo line")).toBeNull();

    expect(parsePrNumberFromText("Merges PR #285 into main.")).toBe(285);
    expect(parsePrNumberFromText("Direct ship to main.")).toBeNull();
    expect(parseTargetBranchFromText("Merges PR #285 into release/v2.")).toBe("release/v2");
    expect(parseTargetBranchFromText("Direct ship to main.")).toBe("main");
  });

  test("classifies direct-ship repos and brief Remote:/Target branch: lines", () => {
    expect(isDirectShipRepo({ nameWithOwner: "smsunarto/bb-plugins", isFork: false })).toBe(true);
    expect(isDirectShipRepo({ nameWithOwner: "SMSUNARTO/tools", isFork: false })).toBe(true);
    expect(isDirectShipRepo({ nameWithOwner: "smsunarto/bb", isFork: true })).toBe(false);
    expect(isDirectShipRepo({ nameWithOwner: "Argus-Labs/game-studio", isFork: false })).toBe(true);
    expect(isDirectShipRepo({ nameWithOwner: "argus-labs/game-studio", isFork: false })).toBe(true);
    expect(isDirectShipRepo({ nameWithOwner: "argus-labs/game-studio", isFork: true })).toBe(false);
    expect(isDirectShipRepo({ nameWithOwner: "get-bb/bb-plugins", isFork: false })).toBe(false);

    expect(briefRemoteSaysDirectShip("Target branch: main\nRemote: direct ship\n")).toBe(true);
    expect(briefRemoteSaysDirectShip("Target branch: main\nRemote: yes: open a PR\n")).toBe(false);
    // Prose mentioning direct ship does not count.
    expect(briefRemoteSaysDirectShip("This repo uses direct ship.\nRemote: push branch\n")).toBe(
      false,
    );
    // Remote: inside a fenced code block does not count.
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

  test("counts review rounds from Review threads' Final comments and returns 0 for skipped", () => {
    const threads = [
      { threadId: "thr_impl", presetName: "Captain Implement · 1" },
      { threadId: "thr_rev", presetName: "Captain Review · 1" },
    ];
    const comments = [
      { body: "Final: implemented feature", kind: "agent", threadId: "thr_impl" },
      { body: "Review round 1 in progress", kind: "agent", threadId: "thr_rev" },
      { body: "Final: 3 findings", kind: "agent", threadId: "thr_rev" },
      { body: "Final: fixed findings", kind: "agent", threadId: "thr_impl" },
      { body: "Final: 0 findings", kind: "agent", threadId: "thr_rev" },
    ];
    expect(countReviewRounds("passed", threads, comments, () => null)).toBe(2);
    expect(countReviewRounds("skipped", threads, comments, () => null)).toBe(0);
  });

  test("summarizes CI check runs and commit statuses into green, pending, failing, or none", () => {
    expect(summarizeChecks([], [])).toEqual(EMPTY_CHECKS);

    const passed = summarizeChecks(
      [
        { name: "Lint", status: "completed", conclusion: "success", html_url: "https://gh/1" },
        { name: "Test", status: "completed", conclusion: "success", html_url: "https://gh/2" },
      ],
      [{ context: "React Doctor", state: "success", target_url: "https://gh/3" }],
    );
    expect(passed).toMatchObject({ status: "passed", passed: 3, pending: 0, failed: 0, total: 3 });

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
    expect(map.get("b.ts")).toContain("+2");
  });
});

describe("shipReview and shipDiff RPCs", () => {
  test("verdict --ship captures PR, commits, files, review rounds, and CI checks; moving PR head never shows the new head's diff", async () => {
    const head1 = "1".repeat(40);
    const head2 = "2".repeat(40);
    let livePrHead = head1;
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

    const compareByHead = new Map<string, CompareData>([
      [
        head1,
        {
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
        },
      ],
      [
        head2,
        {
          commits: [{ sha: head2, subject: "chore: unreviewed follow-up commit" }],
          commitsTruncated: false,
          files: [
            {
              path: "plugins/captain/src/unreviewed.ts",
              previousPath: null,
              status: "added",
              additions: 99,
              deletions: 0,
              binary: false,
            },
          ],
          filesTruncated: false,
          totalAdditions: 99,
          totalDeletions: 0,
          patches: new Map([["plugins/captain/src/unreviewed.ts", "@@ -0,0 +1 @@\n+export {};"]]),
        },
      ],
    ]);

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
      readDefaultBranch: async () => "main",
      async readCompare(_repo, _target, head) {
        const data = compareByHead.get(head);
        if (!data) throw new Error(`unknown head ${head}`);
        return data;
      },
      readFilePatch: async () => null,
      readChecks: async (_repo, head) => {
        expect(head).toBe(head1);
        return liveChecks;
      },
      readBranchHead: async () => null,
    };

    const host = await captainHost({ shipData: provider });
    const captainId = await newCaptain(host);
    const reposDir = join(host.storageRoot, captainId, "repos");
    mkdirSync(reposDir, { recursive: true });
    writeFileSync(join(reposDir, "BBPLUGINS.md"), "Repo: smsunarto/bb-plugins\n");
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
      [
        "verdict",
        "BBPLUGINS-1",
        "review",
        "passed",
        "--head",
        head1,
        "--ship",
        "--reason",
        "Merges PR #285 into main.",
      ],
      captainId,
    );
    expect(verdictRes.exitCode).toBe(0);

    // `asks` returns the captured snapshot immediately from SQLite.
    const asks = (await host.callRpc("asks", { captainId })) as {
      items: {
        id: string;
        ship?: { head: string; reviewRounds: number | null; files: { path: string }[] };
      }[];
    };
    expect(asks.items[0]?.ship).toMatchObject({
      head: head1,
      reviewRounds: 2,
      files: [{ path: "plugins/captain/src/a.ts" }],
    });

    // Now move the PR head past the reviewed head and flip checks to failing.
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
    // Advance clock past the 15s live review TTL.
    host.setNow(host.now() + 20_000);

    const review = (await host.callRpc("shipReview", { captainId, askId: "a1" })) as {
      summary: {
        head: string;
        headMoved: { currentHead: string; source: string } | null;
        files: { path: string }[];
        checks: ShipChecks;
      };
    };
    expect(review.summary.head).toBe(head1);
    expect(review.summary.headMoved).toEqual({ currentHead: head2, source: "pr" });
    expect(review.summary.files.map((f) => f.path)).toEqual(["plugins/captain/src/a.ts"]);
    expect(review.summary.checks.status).toBe("failed");

    // Diff is pinned to head1: never returns head2's file.
    const diffAll = (await host.callRpc("shipDiff", {
      captainId,
      askId: "a1",
      path: null,
    })) as { head: string; files: { path: string; patch: string | null }[] };
    expect(diffAll.head).toBe(head1);
    expect(diffAll.files.map((f) => f.path)).toEqual(["plugins/captain/src/a.ts"]);
    expect(diffAll.files[0]?.patch).toContain("+const z = 4;");

    const diffMovedFile = (await host.callRpc("shipDiff", {
      captainId,
      askId: "a1",
      path: "plugins/captain/src/unreviewed.ts",
    })) as { files: unknown[]; unavailableReason: string | null };
    expect(diffMovedFile.files).toEqual([]);
    expect(diffMovedFile.unavailableReason).toContain("was not changed at");
  });

  test("local git direct-ship: when crew branch moves past recorded head, banner still shows recorded head's files and flags head moved", async () => {
    const repoDir = mkdtempSync(join(tmpdir(), "captain-ship-git-"));
    tempDirs.push(repoDir);
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repoDir,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }).trim();

    git("init", "-b", "main");
    writeFileSync(join(repoDir, "base.txt"), "hello\n");
    git("add", "base.txt");
    git("commit", "-m", "initial commit");

    git("checkout", "-b", "crew/bbp-158");
    writeFileSync(join(repoDir, "reviewed.ts"), "export const reviewed = 1;\n");
    git("add", "reviewed.ts");
    git("commit", "-m", "feat: add reviewed file");
    const recordedHead = git("rev-parse", "HEAD");

    // Advance the crew branch with a second unreviewed commit AFTER the recorded head.
    writeFileSync(join(repoDir, "unreviewed.ts"), "export const extra = 2;\n");
    git("add", "unreviewed.ts");
    git("commit", "-m", "wip: unreviewed commit after review");
    const movedHead = git("rev-parse", "HEAD");
    expect(movedHead).not.toBe(recordedHead);

    const localProvider: ShipDataProvider = {
      readRepoInfo: async (repo) => ({
        nameWithOwner: repo,
        isFork: false,
        parent: null,
        defaultBranch: "main",
      }),
      readPullRequest: async () => null,
      findPullRequestForHead: async () => null,
      readDefaultBranch: async () => "main",
      readCompare: async () => {
        throw new Error("no remote");
      },
      readFilePatch: async () => null,
      readChecks: async () => EMPTY_CHECKS,
      readBranchHead: async () => null,
      readLocalCompare: readLocalGitCompare,
      async readLocalBranchHead(cwd, branch) {
        return execFileSync("git", ["rev-parse", "--verify", branch], {
          cwd,
          encoding: "utf8",
        }).trim();
      },
    };

    const host = await captainHost({ shipData: localProvider });
    const captainId = await newCaptain(host);
    const reposDir = join(host.storageRoot, captainId, "repos");
    mkdirSync(reposDir, { recursive: true });
    writeFileSync(join(reposDir, "BBPLUGINS.md"), "Repo: smsunarto/bb-plugins\n");
    const task = host.addTask("BBPLUGINS-2", {
      title: "Direct ship test",
      description: "Target branch: main\nRemote: direct ship\n",
    });
    const implThread = host.addThread({
      id: "thr_impl_local",
      parentThreadId: captainId,
      environmentBranchName: "crew/bbp-158",
    });
    // Attach the local repo path as the thread's environment cwd.
    Object.assign(implThread, { environment: { cwd: repoDir, branchName: "crew/bbp-158" } });
    host.attach(task.id, "thr_impl_local", "Captain Implement · 1");
    host.server.store.putCrewRole({
      threadId: "thr_impl_local",
      captainId,
      role: "implement",
      reportDueSince: null,
      contractSent: true,
      baseBranch: "main",
    });

    const opened = await runCli(
      host,
      [
        "verdict",
        "BBPLUGINS-2",
        "review",
        "passed",
        "--head",
        recordedHead,
        "--ship",
        "--reason",
        "Direct ship to main.",
      ],
      captainId,
    );
    expect(opened.exitCode).toBe(0);

    const review = (await host.callRpc("shipReview", { captainId, askId: "a1" })) as {
      summary: {
        head: string;
        targetBranch: string;
        pr: null;
        headMoved: { currentHead: string; source: string } | null;
        commits: { sha: string; subject: string }[];
        files: { path: string; additions: number; deletions: number }[];
      };
    };
    expect(review.summary.pr).toBeNull();
    expect(review.summary.targetBranch).toBe("main");
    expect(review.summary.head).toBe(recordedHead);
    expect(review.summary.headMoved).toEqual({ currentHead: movedHead, source: "branch" });
    expect(review.summary.commits).toEqual([
      { sha: recordedHead, subject: "feat: add reviewed file" },
    ]);
    expect(review.summary.files.map((f) => f.path)).toEqual(["reviewed.ts"]);

    const diff = (await host.callRpc("shipDiff", {
      captainId,
      askId: "a1",
      path: "reviewed.ts",
    })) as { head: string; files: { path: string; patch: string | null }[] };
    expect(diff.head).toBe(recordedHead);
    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]?.patch).toContain("export const reviewed = 1;");
  });

  test("preserves captured snapshot files when live compare later fails after branch rewrite", async () => {
    const head1 = "3".repeat(40);
    const head2 = "4".repeat(40);
    let compareAvailable = true;
    let prHead = head1;

    const provider: ShipDataProvider = {
      readRepoInfo: async (repo) => ({
        nameWithOwner: repo,
        isFork: false,
        parent: null,
        defaultBranch: "main",
      }),
      readPullRequest: async (_repo, number) => ({
        number,
        title: "fix: rewrite test",
        url: `https://github.com/smsunarto/bb-plugins/pull/${number}`,
        state: "open",
        baseBranch: "main",
        headSha: prHead,
      }),
      findPullRequestForHead: async () => null,
      readDefaultBranch: async () => "main",
      readCompare: async () => {
        if (!compareAvailable) throw new Error("404 commit no longer reachable");
        return {
          commits: [{ sha: head1, subject: "fix: original reviewed commit" }],
          commitsTruncated: false,
          files: [
            {
              path: "src/kept.ts",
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
          patches: new Map([["src/kept.ts", "@@ -1 +1 @@\n-a\n+b"]]),
        };
      },
      readFilePatch: async () => null,
      readChecks: async () => EMPTY_CHECKS,
      readBranchHead: async () => null,
    };

    const host = await captainHost({ shipData: provider });
    const captainId = await newCaptain(host);
    // Write repos/BBPLUGINS.md in the Captain's Drive and attach PR #99.
    const driveReposDir = join(host.storageRoot, captainId, "repos");
    mkdirSync(driveReposDir, { recursive: true });
    writeFileSync(join(driveReposDir, "BBPLUGINS.md"), "Repo: smsunarto/bb-plugins\n");
    const task3 = host.addTask("BBPLUGINS-3", { title: "Rewrite resilience" });
    host.tasks.pullRequests.set(task3.id, [
      {
        url: "https://github.com/smsunarto/bb-plugins/pull/99",
        number: 99,
        title: "fix: rewrite test",
        state: "open",
        threadIds: [],
      },
    ]);

    const opened = await runCli(
      host,
      ["verdict", "BBPLUGINS-3", "review", "passed", "--head", head1, "--ship"],
      captainId,
    );
    expect(opened.exitCode).toBe(0);

    // Branch was force-pushed to head2 and head1 is no longer reachable via live compare.
    prHead = head2;
    compareAvailable = false;
    host.setNow(host.now() + 20_000);

    const review = (await host.callRpc("shipReview", { captainId, askId: "a1" })) as {
      summary: {
        head: string;
        headMoved: { currentHead: string; source: string } | null;
        files: { path: string }[];
      };
    };
    expect(review.summary.head).toBe(head1);
    expect(review.summary.headMoved).toEqual({ currentHead: head2, source: "pr" });
    expect(review.summary.files.map((f) => f.path)).toEqual(["src/kept.ts"]);
  });
});

describe("verdict --ship path classification", () => {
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

  function makeClassificationProvider(
    repoInfo: ShipRepoInfo | Error,
    prs: ReadonlyMap<number, ShipPullRequest> = new Map(),
  ): ShipDataProvider {
    return {
      async readRepoInfo() {
        if (repoInfo instanceof Error) throw repoInfo;
        return repoInfo;
      },
      async readPullRequest(_repo, number) {
        return prs.get(number) ?? null;
      },
      findPullRequestForHead: async () => null,
      readDefaultBranch: async () => (repoInfo instanceof Error ? null : repoInfo.defaultBranch),
      readCompare: async () => {
        throw new Error("compare unused in classification test");
      },
      readFilePatch: async () => null,
      readChecks: async () => EMPTY_CHECKS,
      readBranchHead: async () => null,
    };
  }

  test("classifies PR path on non-direct-ship repo and ignores misleading --reason", async () => {
    const head = "a".repeat(40);
    const pr: ShipPullRequest = {
      number: 285,
      title: "Show work to review",
      url: "https://github.com/get-bb/bb-plugins/pull/285",
      state: "open",
      baseBranch: "main",
      headSha: head,
    };
    const host = await captainHost({
      shipData: makeClassificationProvider(
        { nameWithOwner: "get-bb/bb-plugins", isFork: false, parent: null, defaultBranch: "main" },
        new Map([[285, pr]]),
      ),
    });
    const captainId = await newCaptain(host);
    writeRepoFile(host, captainId, "BBPLUGINS", "Repo: get-bb/bb-plugins\n");
    const task = host.addTask("BBPLUGINS-10", {
      title: "PR path task",
      description: "Target branch: main\nRemote: direct ship\n",
    });
    host.tasks.pullRequests.set(task.id, [
      { url: pr.url, number: 285, title: pr.title, state: "open", threadIds: [] },
    ]);

    const res = await runCli(
      host,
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
        "--json",
      ],
      captainId,
    );
    expect(res.exitCode).toBe(0);
    const ask = host.server.store.ask("a1");
    expect(ask).toMatchObject({
      shipPath: "pr",
      options: ["Ship", "Hold"],
    });
    expect(ask?.detail).toContain("Ships PR #285 into main.");
    expect(ask?.detail).not.toContain("Ships directly");
  });

  test("classifies direct path on smsunarto/* and Argus-Labs/game-studio and ignores misleading --reason", async () => {
    const head = "b".repeat(40);
    for (const repo of ["smsunarto/bb-plugins", "Argus-Labs/game-studio"]) {
      const host = await captainHost({
        shipData: makeClassificationProvider({
          nameWithOwner: repo,
          isFork: false,
          parent: null,
          defaultBranch: "main",
        }),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", `Repo: ${repo}\n`);
      host.addTask("BBPLUGINS-11", {
        title: "Direct path task",
        description: "Target branch: main. Review diffs against it.\nRemote: direct ship\n",
      });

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
          "--json",
        ],
        captainId,
      );
      expect(res.exitCode, repo).toBe(0);
      const ask = host.server.store.ask("a1");
      expect(ask, repo).toMatchObject({
        shipPath: "direct",
        options: ["Ship", "Hold"],
      });
      expect(ask?.detail, repo).toContain("Ships directly to main, no PR.");
    }
  });

  test("fork owned by smsunarto ships by PR, never direct, and refuses without an open PR", async () => {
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
      shipData: makeClassificationProvider(
        {
          nameWithOwner: "smsunarto/bb",
          isFork: true,
          parent: "get-bb/bb",
          defaultBranch: "main",
        },
        new Map([[77, pr]]),
      ),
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
    expect(host.server.store.asksOf(captainId)).toHaveLength(0);
    expect(host.tasks.calls.filter((call) => call.method === "setField")).toHaveLength(0);

    // Once an open PR is attached, it classifies as PR path.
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
    expect(host.server.store.ask("a1")?.detail).toContain("Ships PR #77 into main.");
  });

  test("direct-ship repo with an open PR classifies as PR path", async () => {
    const head = "d".repeat(40);
    const pr: ShipPullRequest = {
      number: 12,
      title: "Explicit PR on personal repo",
      url: "https://github.com/smsunarto/bb-plugins/pull/12",
      state: "open",
      baseBranch: "main",
      headSha: head,
    };
    const host = await captainHost({
      shipData: makeClassificationProvider(
        {
          nameWithOwner: "smsunarto/bb-plugins",
          isFork: false,
          parent: null,
          defaultBranch: "main",
        },
        new Map([[12, pr]]),
      ),
    });
    const captainId = await newCaptain(host);
    writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
    const task = host.addTask("BBPLUGINS-13", {
      title: "Has PR",
      description: "Target branch: main\nRemote: direct ship\n",
    });
    host.tasks.pullRequests.set(task.id, [
      { url: pr.url, number: 12, title: pr.title, state: "open", threadIds: [] },
    ]);

    const res = await runCli(
      host,
      ["verdict", "BBPLUGINS-13", "review", "passed", "--head", head, "--ship"],
      captainId,
    );
    expect(res.exitCode).toBe(0);
    expect(host.server.store.ask("a1")).toMatchObject({ shipPath: "pr" });
    expect(host.server.store.ask("a1")?.detail).toContain("Ships PR #12 into main.");
  });

  test("refuses to open ship ask when path cannot be classified", async () => {
    const head = "e".repeat(40);

    // 1. Missing repos/<KEY>.md
    {
      const host = await captainHost({
        shipData: makeClassificationProvider({
          nameWithOwner: "smsunarto/bb-plugins",
          isFork: false,
          parent: null,
          defaultBranch: "main",
        }),
      });
      const captainId = await newCaptain(host);
      host.addTask("BBPLUGINS-20", {
        title: "Missing repo file",
        description: "Remote: direct ship\n",
      });
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-20", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("repos/BBPLUGINS.md has no Repo: <owner>/<repo> line");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
    }

    // 2. Multiple Repo: lines
    {
      const host = await captainHost({
        shipData: makeClassificationProvider({
          nameWithOwner: "smsunarto/bb-plugins",
          isFork: false,
          parent: null,
          defaultBranch: "main",
        }),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/a\nRepo: smsunarto/b\n");
      host.addTask("BBPLUGINS-21", {
        title: "Two repos",
        description: "Remote: direct ship\n",
      });
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-21", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("has 2 Repo: lines");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
    }

    // 3. gh repo view fails
    {
      const host = await captainHost({
        shipData: makeClassificationProvider(new Error("gh auth failed")),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      host.addTask("BBPLUGINS-22", {
        title: "gh down",
        description: "Remote: direct ship\n",
      });
      const res = await runCli(
        host,
        ["verdict", "BBPLUGINS-22", "review", "passed", "--head", head, "--ship"],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("gh repo view smsunarto/bb-plugins failed");
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
    }

    // 4. Direct-ship repo whose brief Remote: does NOT say direct ship (even if prose does) and has no PR
    {
      const host = await captainHost({
        shipData: makeClassificationProvider({
          nameWithOwner: "smsunarto/bb-plugins",
          isFork: false,
          parent: null,
          defaultBranch: "main",
        }),
      });
      const captainId = await newCaptain(host);
      writeRepoFile(host, captainId, "BBPLUGINS", "Repo: smsunarto/bb-plugins\n");
      host.addTask("BBPLUGINS-23", {
        title: "Missing Remote direct ship",
        description: "Direct ship prose only.\nRemote: push branch and open draft PR\n",
      });
      const res = await runCli(
        host,
        [
          "verdict",
          "BBPLUGINS-23",
          "review",
          "passed",
          "--head",
          head,
          "--ship",
          "--reason",
          "Direct ship to main.",
        ],
        captainId,
      );
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain('brief Remote: line does not say "direct ship"');
      expect(host.server.store.asksOf(captainId)).toHaveLength(0);
    }
  });
});
