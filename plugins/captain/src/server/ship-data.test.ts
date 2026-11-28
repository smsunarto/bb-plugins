import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { ShipChecks, ShipPullRequest } from "../contract/ship.ts";
import {
  countReviewRounds,
  EMPTY_CHECKS,
  extractShipNote,
  parsePrNumberFromText,
  parseRepoFromDrive,
  parseRepoFromPrUrl,
  parseTargetBranchFromText,
  readLocalGitCompare,
  splitUnifiedDiffByPath,
  summarizeChecks,
  type CompareData,
  type ShipDataProvider,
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

  test("strips boilerplate ship prose while keeping skip reasons and custom notes", () => {
    const sha = "a".repeat(40);
    expect(
      extractShipNote(
        `Review passed at ${sha}. Merges PR #285 into main (PR is a draft; marked ready at ship). Merge lets the Captain ship it at that head: merge its PR, or fast-forward the target branch for a direct-ship repo. Hold keeps it open.`,
        "passed",
      ),
    ).toBeNull();
    expect(
      extractShipNote(
        `Review skipped at ${sha}. Docs text only. Merge lets the Captain ship it at that head: merge its PR, or fast-forward the target branch for a direct-ship repo. Hold keeps it open.`,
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
    const task = host.addTask("BBPLUGINS-2", { title: "Direct ship test" });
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
    // Write repos/BBPLUGINS.md in the Captain's Drive so repo resolves even without task PR attachment.
    const driveReposDir = join(host.storageRoot, captainId, "repos");
    mkdirSync(driveReposDir, { recursive: true });
    writeFileSync(join(driveReposDir, "BBPLUGINS.md"), "Repo: smsunarto/bb-plugins\n");
    host.addTask("BBPLUGINS-3", { title: "Rewrite resilience" });

    const opened = await runCli(
      host,
      [
        "verdict",
        "BBPLUGINS-3",
        "review",
        "passed",
        "--head",
        head1,
        "--ship",
        "--reason",
        "Merges PR #99 into main.",
      ],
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
