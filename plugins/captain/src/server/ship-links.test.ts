import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  buildReviewLink,
  buildShipLinks,
  buildSourceControlLink,
  derivePrChangeKey,
  githubCompareUrl,
  isSafeRepo,
  shipPreviewSchema,
  shipSummarySchema,
  sourceControlReviewUrl,
  taskDetailUrl,
  threadMessageUrl,
  type ShipPullRequest,
  type ShipReviewResult,
} from "../contract/ship.ts";
import { parseExactHeadPullRequest, type ShipDataProvider } from "./ship-data.ts";
import {
  extractCompletedTimelineTurns,
  matchesAskMessage,
  resolveShipAskMessageFromTimeline,
  type TimelineRowLike,
  type TimelineSnapshotLike,
} from "./ship-links.ts";
import { MESSAGE_SEQ_NONE, visibleMessageSeq } from "./store.ts";
import { captainHost, deferred, newCaptain } from "../../test/test-host.ts";

const HEAD = "a".repeat(40);
const OTHER_HEAD = "f".repeat(40);
const MERGE_BASE = "b".repeat(40);

function writeRepoDoc(
  host: Awaited<ReturnType<typeof captainHost>>,
  captainId: string,
  repo: string,
) {
  const dir = join(host.storageRoot, captainId, "repos");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "BBPLUGINS.md"), `Repo: ${repo}\n`);
}

function makeProvider(overrides: Partial<ShipDataProvider> = {}): ShipDataProvider {
  return {
    async readRepoInfo(repo) {
      return { nameWithOwner: repo, isFork: false, parent: null, defaultBranch: "main" };
    },
    async readPullRequest() {
      return null;
    },
    async findPullRequestForHead() {
      return null;
    },
    async readCompare() {
      return {
        mergeBase: MERGE_BASE,
        commits: [{ sha: HEAD, subject: "feat(captain): ship links" }],
        commitsTruncated: false,
        files: [
          {
            path: "plugins/captain/src/app/ship-links-card.tsx",
            previousPath: null,
            status: "added",
            additions: 120,
            deletions: 0,
            binary: false,
          },
        ],
        filesTruncated: false,
        totalAdditions: 120,
        totalDeletions: 0,
        patches: new Map(),
      };
    },
    async readFilePatch() {
      return null;
    },
    async readChecks() {
      return { status: "passed", passed: 2, pending: 0, failed: 0, total: 2, items: [] };
    },
    async readBranchHead() {
      return HEAD;
    },
    ...overrides,
  };
}

function turnRow(
  turnId: string,
  opts: {
    status: "completed" | "error" | "interrupted" | "pending";
    seqStart: number;
    seqEnd: number;
    startedAt: number;
    completedAt: number | null;
    children?: unknown[] | null;
  },
): TimelineRowLike & Record<string, unknown> {
  return {
    id: `root:thr_cap:${turnId}:turn`,
    kind: "turn",
    turnId,
    sourceSeqStart: opts.seqStart,
    sourceSeqEnd: opts.seqEnd,
    startedAt: opts.startedAt,
    createdAt: opts.completedAt ?? opts.startedAt,
    status: opts.status,
    summaryCount: 1,
    completedAt: opts.completedAt,
    children: opts.children ?? null,
  };
}

function assistantRow(
  turnId: string | null,
  opts: {
    seq: number;
    createdAt: number;
    text: string;
    startedAt?: number;
    parentToolCallId?: string;
    suppress?: boolean;
  },
): TimelineRowLike & Record<string, unknown> {
  return {
    id: `root:msg_${opts.seq}`,
    kind: "conversation",
    role: "assistant",
    turnId,
    messageSeq: opts.seq,
    sourceSeqStart: opts.seq,
    sourceSeqEnd: opts.seq,
    startedAt: opts.startedAt ?? opts.createdAt - 5,
    createdAt: opts.createdAt,
    text: opts.text,
    ...(opts.parentToolCallId === undefined ? {} : { parentToolCallId: opts.parentToolCallId }),
    ...(opts.suppress === true ? { presentation: { suppress: true } } : {}),
  };
}

function systemRow(
  turnId: string | null,
  opts: {
    seq: number;
    createdAt: number;
    systemKind: "error" | "operation" | "debug" | "reconnect";
    operationKind?: string;
    status?: "completed" | "error" | "interrupted" | "pending" | null;
    suppress?: boolean;
  },
): TimelineRowLike & Record<string, unknown> {
  return {
    id: `root:sys_${opts.seq}`,
    kind: "system",
    turnId,
    sourceSeqStart: opts.seq,
    sourceSeqEnd: opts.seq,
    startedAt: opts.createdAt,
    createdAt: opts.createdAt,
    systemKind: opts.systemKind,
    ...(opts.operationKind === undefined ? {} : { operationKind: opts.operationKind }),
    status: opts.status ?? null,
    title: opts.operationKind ?? opts.systemKind,
    detail: null,
    ...(opts.suppress === true ? { presentation: { suppress: true } } : {}),
  };
}

function workRow(
  turnId: string,
  opts: {
    seq: number;
    createdAt: number;
    workKind?: string;
    status?: "completed" | "error" | "interrupted" | "pending";
    suppress?: boolean;
    childRows?: unknown[] | null;
  },
): TimelineRowLike & Record<string, unknown> {
  return {
    id: `root:work_${opts.seq}`,
    kind: "work",
    workKind: opts.workKind ?? "command",
    turnId,
    sourceSeqStart: opts.seq,
    sourceSeqEnd: opts.seq,
    startedAt: opts.createdAt,
    createdAt: opts.createdAt,
    status: opts.status ?? "completed",
    ...(opts.suppress === true ? { presentation: { suppress: true } } : {}),
    ...(opts.childRows === undefined ? {} : { childRows: opts.childRows }),
  };
}

describe("ship-links pure helpers, URL encoding, and schemas", () => {
  test("sourceControlReviewUrl double-encodes ChangeKey for Source Control's navPanel route", () => {
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185";
    const url = sourceControlReviewUrl(key);
    expect(url).toBe(
      `/plugins/source-control/source-control/c/${encodeURIComponent(encodeURIComponent(key))}/overview`,
    );
    const segment = url.split("/")[5]!;
    expect(decodeURIComponent(decodeURIComponent(segment))).toBe(key);
  });

  test("derivePrChangeKey requires explicit pr.headOwner and pr.headBranch and never guesses from base owner or crewBranch", () => {
    const sameRepo: ShipPullRequest = {
      number: 297,
      title: "Same repo",
      url: "https://github.com/smsunarto/bb-plugins/pull/297",
      state: "open",
      baseBranch: "main",
      headSha: HEAD,
      headBranch: "Scott/BBP-185",
      headOwner: "SmSunarto",
    };
    expect(derivePrChangeKey({ repo: "SmSunarto/BB-Plugins", pr: sameRepo })).toBe(
      "gh:smsunarto/bb-plugins:smsunarto:Scott/BBP-185",
    );

    const forkPr: ShipPullRequest = {
      ...sameRepo,
      headOwner: "Contributor-Fork",
      headBranch: "fix/issue-1",
    };
    expect(derivePrChangeKey({ repo: "smsunarto/bb-plugins", pr: forkPr })).toBe(
      "gh:smsunarto/bb-plugins:contributor-fork:fix/issue-1",
    );

    // Missing or empty headOwner MUST return null (never guess base owner).
    expect(
      derivePrChangeKey({
        repo: "basecamp/omarchy",
        pr: { ...sameRepo, headOwner: undefined },
      }),
    ).toBeNull();
    expect(
      derivePrChangeKey({
        repo: "basecamp/omarchy",
        pr: { ...sameRepo, headOwner: null },
      }),
    ).toBeNull();
    expect(
      derivePrChangeKey({
        repo: "basecamp/omarchy",
        pr: { ...sameRepo, headOwner: "   " },
      }),
    ).toBeNull();

    // Missing or empty headBranch MUST return null (never guess crewBranch).
    expect(
      derivePrChangeKey({
        repo: "smsunarto/bb-plugins",
        pr: { ...sameRepo, headBranch: undefined },
      }),
    ).toBeNull();
    expect(
      derivePrChangeKey({
        repo: "smsunarto/bb-plugins",
        pr: { ...sameRepo, headBranch: null },
      }),
    ).toBeNull();
    expect(
      derivePrChangeKey({
        repo: "smsunarto/bb-plugins",
        pr: { ...sameRepo, headBranch: "" },
      }),
    ).toBeNull();

    // Rejects unsafe repo or `:` in branch/owner.
    expect(derivePrChangeKey({ repo: "owner/repo/../../settings", pr: sameRepo })).toBeNull();
    expect(
      derivePrChangeKey({
        repo: "smsunarto/bb-plugins",
        pr: { ...sameRepo, headBranch: "bad:branch" },
      }),
    ).toBeNull();
    expect(
      derivePrChangeKey({
        repo: "smsunarto/bb-plugins",
        pr: { ...sameRepo, headOwner: "bad:owner" },
      }),
    ).toBeNull();
  });

  test("parseExactHeadPullRequest handles unrelated deleted-fork PRs and normalizes empty head fields to null", () => {
    const rawWithUnrelatedDeletedFork = JSON.stringify([
      {
        number: 101,
        title: "Old deleted-fork PR",
        url: "https://github.com/smsunarto/bb-plugins/pull/101",
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefOid: OTHER_HEAD,
        headRefName: "",
        headRepositoryOwner: { id: "", login: "" },
      },
      {
        number: 102,
        title: "Deleted-fork with nulls",
        url: "https://github.com/smsunarto/bb-plugins/pull/102",
        state: "OPEN",
        baseRefName: "main",
        headRefOid: "c".repeat(40),
        headRefName: null,
        headRepositoryOwner: { id: null, login: null },
      },
      {
        number: 300,
        title: "Target PR",
        url: "https://github.com/smsunarto/bb-plugins/pull/300",
        state: "OPEN",
        isDraft: true,
        baseRefName: "main",
        headRefOid: HEAD,
        headRefName: "scott/bbp-185",
        headRepositoryOwner: { id: "MDQ6VXNlcjE=", login: "smsunarto" },
      },
    ]);

    expect(parseExactHeadPullRequest(rawWithUnrelatedDeletedFork, HEAD)).toEqual({
      number: 300,
      title: "Target PR",
      url: "https://github.com/smsunarto/bb-plugins/pull/300",
      state: "draft",
      baseBranch: "main",
      headSha: HEAD,
      headBranch: "scott/bbp-185",
      headOwner: "smsunarto",
    });

    // When the matching PR itself comes from a deleted fork, empty strings normalize
    // to absent fields so buildSourceControlLink falls back to pr.url.
    const deletedForkMatch = parseExactHeadPullRequest(rawWithUnrelatedDeletedFork, OTHER_HEAD);
    expect(deletedForkMatch).toEqual({
      number: 101,
      title: "Old deleted-fork PR",
      url: "https://github.com/smsunarto/bb-plugins/pull/101",
      state: "open",
      baseBranch: "main",
      headSha: OTHER_HEAD,
    });
    expect(
      buildSourceControlLink({
        path: "pr",
        head: OTHER_HEAD,
        targetBranch: "main",
        repo: "smsunarto/bb-plugins",
        pr: deletedForkMatch,
        sourceControlKey: null,
      }),
    ).toEqual({
      kind: "external",
      href: "https://github.com/smsunarto/bb-plugins/pull/101",
      label: "PR #101",
    });
  });

  test("githubCompareUrl validates repo via SAFE_REPO_RE and percent-encodes segments", () => {
    expect(githubCompareUrl("smsunarto/bb-plugins", "release/1.0", HEAD)).toBe(
      `https://github.com/smsunarto/bb-plugins/compare/release%2F1.0...${HEAD}`,
    );
    expect(githubCompareUrl("owner/repo/../../settings", "main", HEAD)).toBeNull();
    expect(githubCompareUrl("owner/..", "main", HEAD)).toBeNull();
    expect(githubCompareUrl("smsunarto/bb-plugins", "", HEAD)).toBeNull();
    expect(githubCompareUrl("smsunarto/bb-plugins", "main", "")).toBeNull();
    expect(isSafeRepo("smsunarto/bb-plugins")).toBe(true);
    expect(isSafeRepo("owner/repo/../../settings")).toBe(false);
    expect(isSafeRepo("-owner/repo")).toBe(false);
  });

  test("threadMessageUrl and taskDetailUrl percent-encode special characters safely", () => {
    expect(threadMessageUrl("proj_a/b", "thr_cap#1", 42)).toBe(
      "/projects/proj_a%2Fb/threads/thr_cap%231#msg=42",
    );
    expect(threadMessageUrl("proj_personal", "thr_cap1", 7)).toBe("/threads/thr_cap1#msg=7");
    expect(threadMessageUrl(null, "thr_cap1", 0)).toBe("/threads/thr_cap1#msg=0");
    expect(taskDetailUrl("BBP/185#1")).toBe("/plugins/scott-tasks/tasks/task/BBP%2F185%231");
  });

  test("shipSummarySchema and shipPreviewSchema reject unsafe repo values", () => {
    const baseSummary = {
      path: "direct" as const,
      head: HEAD,
      mergeBase: MERGE_BASE,
      targetBranch: "main",
      repo: "owner/repo/../../settings",
      crewBranch: "scott/fix",
      pr: null,
      verdict: "passed" as const,
      reviewRounds: 1,
      note: null,
      commits: [],
      commitsTruncated: false,
      files: [],
      filesTruncated: false,
      totalAdditions: 0,
      totalDeletions: 0,
      checks: { status: "none" as const, passed: 0, pending: 0, failed: 0, total: 0, items: [] },
      checksCapturedAt: null,
      checksStale: false,
      headMoved: null,
      unavailableReason: null,
      diffAvailable: true,
    };
    expect(shipSummarySchema.safeParse(baseSummary).success).toBe(false);
    expect(
      shipPreviewSchema.safeParse({
        path: "direct",
        head: HEAD,
        targetBranch: "main",
        pr: null,
        verdict: "passed",
        reviewRounds: 1,
        commitCount: 0,
        commitsTruncated: false,
        fileCount: 0,
        filesTruncated: false,
        totalAdditions: 0,
        totalDeletions: 0,
        checks: baseSummary.checks,
        checksCapturedAt: null,
        checksStale: false,
        headMoved: null,
        unavailableReason: null,
        diffAvailable: true,
        repo: "owner/repo/../../settings",
      }).success,
    ).toBe(false);
  });

  test("buildSourceControlLink and buildReviewLink handle PR, PR fallback without headOwner/headBranch, direct compare, message, none marker, task, and null", () => {
    const prWithBranch: ShipPullRequest = {
      number: 300,
      title: "Ship links",
      url: "https://github.com/smsunarto/bb-plugins/pull/300",
      state: "open",
      baseBranch: "main",
      headSha: HEAD,
      headBranch: "scott/bbp-185",
      headOwner: "smsunarto",
    };
    expect(
      buildSourceControlLink({
        path: "pr",
        head: HEAD,
        targetBranch: "main",
        repo: "smsunarto/bb-plugins",
        pr: prWithBranch,
        sourceControlKey: null,
      }),
    ).toEqual({
      kind: "change",
      key: "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185",
      href: sourceControlReviewUrl("gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185"),
      label: "PR #300",
    });

    // Missing headOwner falls back to GitHub PR URL even when headBranch exists.
    expect(
      buildSourceControlLink({
        path: "pr",
        head: HEAD,
        targetBranch: "main",
        repo: "basecamp/omarchy",
        pr: { ...prWithBranch, headOwner: null },
        sourceControlKey: null,
      }),
    ).toEqual({
      kind: "external",
      href: "https://github.com/smsunarto/bb-plugins/pull/300",
      label: "PR #300",
    });

    // Missing headBranch falls back to GitHub PR URL.
    expect(
      buildSourceControlLink({
        path: "pr",
        head: HEAD,
        targetBranch: "main",
        repo: "smsunarto/bb-plugins",
        pr: { ...prWithBranch, headBranch: null },
        sourceControlKey: null,
      }),
    ).toEqual({
      kind: "external",
      href: "https://github.com/smsunarto/bb-plugins/pull/300",
      label: "PR #300",
    });

    // Direct path always links to pinned GitHub compare URL.
    expect(
      buildSourceControlLink({
        path: "direct",
        head: HEAD,
        targetBranch: "release/1.0",
        repo: "smsunarto/bb-plugins",
        pr: null,
        sourceControlKey: "gh:smsunarto/bb-plugins:smsunarto:scott/direct",
      }),
    ).toEqual({
      kind: "external",
      href: `https://github.com/smsunarto/bb-plugins/compare/release%2F1.0...${HEAD}`,
      label: `release/1.0...${HEAD.slice(0, 7)}`,
    });

    expect(
      buildReviewLink({
        captainId: "thr_cap",
        captainProjectId: "proj_cap",
        messageSeq: 12,
        taskKey: "BBP-185",
      }),
    ).toEqual({ kind: "message", projectId: "proj_cap", threadId: "thr_cap", seq: 12 });

    expect(visibleMessageSeq(MESSAGE_SEQ_NONE)).toBeNull();
    expect(visibleMessageSeq(null)).toBeNull();
    expect(visibleMessageSeq(0)).toBe(0);

    // MESSAGE_SEQ_NONE (-1) falls back to task detail page.
    expect(
      buildReviewLink({
        captainId: "thr_cap",
        captainProjectId: "proj_cap",
        messageSeq: MESSAGE_SEQ_NONE,
        taskKey: "BBP-185",
      }),
    ).toEqual({
      kind: "task",
      taskKey: "BBP-185",
      href: "/plugins/scott-tasks/tasks/task/BBP-185",
    });

    expect(
      buildShipLinks({
        captainId: "thr_cap",
        captainProjectId: "proj_cap",
        messageSeq: null,
        taskKey: null,
        summary: null,
      }),
    ).toEqual({ sourceControl: null, review: null });
  });

  test("matchesAskMessage enforces word boundaries", () => {
    expect(
      matchesAskMessage("Ready to ship BBP-185 (ask a1).", { askId: "a1", taskKey: "BBP-185" }),
    ).toBe(true);
    expect(matchesAskMessage("Ask a10 is waiting", { askId: "a1", taskKey: "BBP-185" })).toBe(
      false,
    );
    expect(matchesAskMessage("See BBP-1850 for context", { askId: "a1", taskKey: "BBP-185" })).toBe(
      false,
    );
  });
});

describe("timeline-based message resolution", () => {
  test("ignores a subagent turn mid-way (nested children, delegation childRows, and parentToolCallId) and selects the top-level terminal message", () => {
    const ask = { id: "a1", taskKey: "BBP-185", askedAt: 1_000 };
    const timeline: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_1", {
          status: "completed",
          seqStart: 8,
          seqEnd: 15,
          startedAt: 900,
          completedAt: 1_200,
          children: [
            assistantRow("turn_sub", {
              seq: 11,
              createdAt: 1_020,
              text: "Subagent nested BBP-185 summary",
            }),
          ],
        }),
        workRow("turn_1", {
          seq: 12,
          createdAt: 1_040,
          workKind: "delegation",
          status: "completed",
          childRows: [
            assistantRow("turn_sub", {
              seq: 13,
              createdAt: 1_050,
              text: "Delegation child BBP-185 summary",
            }),
          ],
        }),
        assistantRow("turn_1", {
          seq: 14,
          createdAt: 1_060,
          parentToolCallId: "tc_sub",
          text: "Subagent top-level leaked BBP-185",
        }),
        assistantRow("turn_1", {
          seq: 16,
          createdAt: 1_150,
          text: "Ready to ship BBP-185 (PR #300).",
        }),
      ],
    };

    expect(resolveShipAskMessageFromTimeline(timeline, ask)).toBe(16);
  });

  test("mutation check: subagent filter rejects subagent-only match (parentToolCallId and nested children)", () => {
    const ask = { id: "a1", taskKey: "BBP-185", askedAt: 1_000 };

    // Only a row carrying parentToolCallId mentions BBP-185; no root reply follows it.
    // Removing the parentToolCallId check in isSubagentTimelineRow fails this test!
    const parentToolCallOnly: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_1", {
          status: "completed",
          seqStart: 10,
          seqEnd: 12,
          startedAt: 900,
          completedAt: 1_200,
        }),
        assistantRow("turn_1", {
          seq: 13,
          createdAt: 1_100,
          parentToolCallId: "tc_sub",
          text: "Subagent report for BBP-185",
        }),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(parentToolCallOnly, ask)).toBe(MESSAGE_SEQ_NONE);

    // Only a nested child inside turn.children mentions BBP-185; root reply is unrelated.
    const nestedChildOnly: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_1", {
          status: "completed",
          seqStart: 10,
          seqEnd: 12,
          startedAt: 900,
          completedAt: 1_200,
          children: [
            assistantRow("turn_sub", {
              seq: 11,
              createdAt: 1_050,
              text: "Subagent report for BBP-185",
            }),
          ],
        }),
        assistantRow("turn_1", {
          seq: 14,
          createdAt: 1_150,
          text: "All clear.",
        }),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(nestedChildOnly, ask)).toBe(MESSAGE_SEQ_NONE);
  });

  test("keeps terminal assistant message when followed by trailing reasoning or suppressed items", () => {
    const ask = { id: "a1", taskKey: "BBP-185", askedAt: 1_000 };
    const timeline: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_1", {
          status: "completed",
          seqStart: 10,
          seqEnd: 19,
          startedAt: 900,
          completedAt: 1_300,
        }),
        assistantRow("turn_1", {
          seq: 20,
          createdAt: 1_200,
          text: "Ready to ship BBP-185.",
        }),
        systemRow("turn_1", {
          seq: 21,
          createdAt: 1_250,
          systemKind: "operation",
          operationKind: "reasoning",
          status: "completed",
        }),
        workRow("turn_1", {
          seq: 22,
          createdAt: 1_260,
          status: "completed",
          suppress: true,
        }),
        assistantRow("turn_1", {
          seq: 23,
          createdAt: 1_270,
          text: "Suppressed trailing note",
          suppress: true,
        }),
      ],
    };

    expect(resolveShipAskMessageFromTimeline(timeline, ask)).toBe(20);
  });

  test("mutation check: suppress filter rejects suppressed-only assistant match", () => {
    const ask = { id: "a1", taskKey: "BBP-185", askedAt: 1_000 };
    // The ONLY assistant row mentioning BBP-185 is suppressed, with nothing after it.
    // Removing isSuppressedTimelineRow fails this test!
    const timeline: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_1", {
          status: "completed",
          seqStart: 10,
          seqEnd: 12,
          startedAt: 900,
          completedAt: 1_200,
        }),
        assistantRow("turn_1", {
          seq: 13,
          createdAt: 1_150,
          text: "Suppressed BBP-185 message",
          suppress: true,
        }),
      ],
    };

    expect(resolveShipAskMessageFromTimeline(timeline, ask)).toBe(MESSAGE_SEQ_NONE);
  });

  test("does not count failed, interrupted, or pending turns; waits for the next completed turn", () => {
    const ask = { id: "a1", taskKey: "BBP-185", askedAt: 1_000 };

    const failedTimeline: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_err", {
          status: "error",
          seqStart: 10,
          seqEnd: 12,
          startedAt: 1_010,
          completedAt: 1_100,
        }),
        assistantRow("turn_err", {
          seq: 11,
          createdAt: 1_050,
          text: "Starting BBP-185 presentation...",
        }),
        systemRow("turn_err", {
          seq: 12,
          createdAt: 1_100,
          systemKind: "error",
          status: "error",
        }),
      ],
    };
    expect(extractCompletedTimelineTurns(failedTimeline)).toEqual([]);
    expect(resolveShipAskMessageFromTimeline(failedTimeline, ask)).toBeNull();

    const interruptedTimeline: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_int", {
          status: "interrupted",
          seqStart: 15,
          seqEnd: 17,
          startedAt: 1_110,
          completedAt: 1_200,
        }),
        assistantRow("turn_int", {
          seq: 16,
          createdAt: 1_150,
          text: "Partial BBP-185",
        }),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(interruptedTimeline, ask)).toBeNull();

    const pendingTimeline: TimelineSnapshotLike = {
      rows: [
        workRow("turn_pend", { seq: 20, createdAt: 1_250, status: "pending" }),
        assistantRow("turn_pend", { seq: 21, createdAt: 1_260, text: "Streaming BBP-185" }),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(pendingTimeline, ask)).toBeNull();

    // Once a completed turn finishes after those failures, it IS selected.
    const recoveredTimeline: TimelineSnapshotLike = {
      rows: [
        ...failedTimeline.rows,
        ...interruptedTimeline.rows,
        turnRow("turn_ok", {
          status: "completed",
          seqStart: 30,
          seqEnd: 34,
          startedAt: 1_300,
          completedAt: 1_400,
        }),
        assistantRow("turn_ok", {
          seq: 35,
          createdAt: 1_390,
          text: "Ready to ship BBP-185.",
        }),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(recoveredTimeline, ask)).toBe(35);
  });

  test("resolves to the presenting message when a completed turn contains a failed tool call (both flat and collapse display)", () => {
    const ask = { id: "a1", taskKey: "BBP-185", askedAt: 1_000 };

    // Flat completed-turn display: failed command work row inside the presenting turn
    // must NOT mark the turn failed or let a later routine turn steal the jump target.
    const flatWithFailedTool: TimelineSnapshotLike = {
      rows: [
        assistantRow("turn_1", {
          seq: 10,
          createdAt: 1_020,
          text: "Mid-turn note about BBP-185 before command",
        }),
        workRow("turn_1", {
          seq: 11,
          createdAt: 1_040,
          workKind: "command",
          status: "error",
        }),
        assistantRow("turn_1", {
          seq: 12,
          createdAt: 1_080,
          text: "Ready to ship BBP-185 (PR #305).",
        }),
        // Later unrelated routine turn naming BBP-185 must never become the jump target.
        workRow("turn_2", {
          seq: 20,
          createdAt: 5_000,
          workKind: "command",
          status: "completed",
        }),
        assistantRow("turn_2", {
          seq: 21,
          createdAt: 5_050,
          text: "Routine check: BBP-185 still open.",
        }),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(flatWithFailedTool, ask)).toBe(12);

    // Collapse display: completed turn summary containing a failed tool call (and even
    // an ungrouped top-level failed work row) still resolves to the presenting message.
    const collapseWithFailedTool: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_1", {
          status: "completed",
          seqStart: 10,
          seqEnd: 13,
          startedAt: 950,
          completedAt: 1_100,
          children: [
            workRow("turn_1", {
              seq: 11,
              createdAt: 1_030,
              workKind: "command",
              status: "error",
            }),
          ],
        }),
        workRow("turn_1", {
          seq: 12,
          createdAt: 1_050,
          workKind: "command",
          status: "error",
        }),
        assistantRow("turn_1", {
          seq: 14,
          createdAt: 1_090,
          text: "Ready to ship BBP-185 (PR #305).",
        }),
        turnRow("turn_2", {
          status: "completed",
          seqStart: 20,
          seqEnd: 21,
          startedAt: 5_000,
          completedAt: 5_100,
        }),
        assistantRow("turn_2", {
          seq: 22,
          createdAt: 5_090,
          text: "Routine check: BBP-185 still open.",
        }),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(collapseWithFailedTool, ask)).toBe(14);
  });

  test("marks asks as MESSAGE_SEQ_NONE when the first completed turn omits task/ask or when the ask predates the timeline window", () => {
    const ask = { id: "a1", taskKey: "BBP-185", askedAt: 1_000 };

    // First completed turn omits BBP-185; a later unrelated turn mentions BBP-185.
    // Must return MESSAGE_SEQ_NONE and NEVER pick the later turn!
    const twoTurns: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_1", {
          status: "completed",
          seqStart: 10,
          seqEnd: 12,
          startedAt: 950,
          completedAt: 1_100,
        }),
        assistantRow("turn_1", {
          seq: 13,
          createdAt: 1_090,
          text: "Opened a ship ask; moving on to the next task.",
        }),
        turnRow("turn_2", {
          status: "completed",
          seqStart: 20,
          seqEnd: 22,
          startedAt: 2_000,
          completedAt: 2_100,
        }),
        assistantRow("turn_2", {
          seq: 23,
          createdAt: 2_090,
          text: "Routine check: BBP-185 is still snoozed.",
        }),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(twoTurns, ask)).toBe(MESSAGE_SEQ_NONE);

    // Pre-existing ask older than the paged timeline window gets MESSAGE_SEQ_NONE immediately.
    const pagedWindow: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_99", {
          status: "completed",
          seqStart: 900,
          seqEnd: 910,
          startedAt: 50_000,
          completedAt: 50_100,
        }),
        assistantRow("turn_99", {
          seq: 911,
          createdAt: 50_090,
          text: "Weekly sweep: BBP-185 still open.",
        }),
      ],
      timelinePage: { olderCursor: { anchorId: "root:msg_899", anchorSeq: 899 } },
    };
    expect(resolveShipAskMessageFromTimeline(pagedWindow, ask)).toBe(MESSAGE_SEQ_NONE);
  });
});

describe("ship-ask link persistence, coalescing, signal, and evict race", () => {
  test("PR path derives deterministic ChangeKey, falls back to task page before idle, persists seq once on idle, and never rescans", async () => {
    const pr: ShipPullRequest = {
      number: 297,
      title: "Ship-ask links",
      url: "https://github.com/smsunarto/bb-plugins/pull/297",
      state: "open",
      baseBranch: "main",
      headSha: HEAD,
      headBranch: "scott/bbp-185",
      headOwner: "smsunarto",
    };
    const host = await captainHost({
      shipData: makeProvider({
        async readPullRequest() {
          return pr;
        },
        async findPullRequestForHead() {
          return pr;
        },
      }),
    });
    const captainId = await newCaptain(host);
    const captainHomeProject = host.server.store.captain(captainId)!.homeProjectId;
    writeRepoDoc(host, captainId, "smsunarto/bb-plugins");

    const task = host.addTask("BBPLUGINS-10", { title: "Add ship links" });
    const impl = host.addThread({
      id: "thr_impl10",
      parentThreadId: captainId,
      environmentBranchName: "scott/bbp-185",
    });
    host.attach(task.id, impl.id, "Implement");

    const verdict = await host.harness.behavior.runCli(
      ["verdict", "BBPLUGINS-10", "review", "passed", "--head", HEAD, "--ship", "--json"],
      { threadId: captainId },
    );
    expect(verdict.exitCode).toBe(0);

    const ask = host.server.store.ask("a1")!;
    expect(ask.messageSeq).toBeNull();

    // Before Captain finishes replying, banner item + shipReview fall back to task detail page with 0 timeline reads.
    const asksBefore = (await host.callRpc("asks", { captainId })) as {
      items: {
        id: string;
        task: string | null;
        messageSeq?: number | null;
        captainProjectId?: string | null;
      }[];
    };
    const itemBefore = asksBefore.items[0]!;
    expect(itemBefore).toMatchObject({
      id: "a1",
      task: "BBPLUGINS-10",
      captainProjectId: captainHomeProject,
    });
    expect(itemBefore.messageSeq).toBeUndefined();
    const beforeIdle = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;
    const expectedKey = "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185";
    expect(
      buildShipLinks({
        captainId,
        captainProjectId: itemBefore.captainProjectId,
        messageSeq: itemBefore.messageSeq,
        taskKey: itemBefore.task,
        summary: beforeIdle.summary,
      }),
    ).toEqual({
      sourceControl: {
        kind: "change",
        key: expectedKey,
        href: sourceControlReviewUrl(expectedKey),
        label: "PR #297",
      },
      review: {
        kind: "task",
        taskKey: "BBPLUGINS-10",
        href: "/plugins/scott-tasks/tasks/task/BBPLUGINS-10",
      },
    });
    expect(host.timelineCalls).toHaveLength(0);

    // Timeline has an earlier completed turn, plus the presenting turn with a mid-way subagent and trailing reasoning.
    host.timelines.set(captainId, {
      rows: [
        turnRow("turn_old", {
          status: "completed",
          seqStart: 1,
          seqEnd: 4,
          startedAt: ask.askedAt - 900,
          completedAt: ask.askedAt - 500,
        }),
        assistantRow("turn_old", {
          seq: 5,
          createdAt: ask.askedAt - 510,
          text: "Earlier BBPLUGINS-10 note",
        }),
        turnRow("turn_present", {
          status: "completed",
          seqStart: 8,
          seqEnd: 11,
          startedAt: ask.askedAt - 100,
          completedAt: ask.askedAt + 60,
          children: [
            assistantRow("turn_sub", {
              seq: 9,
              createdAt: ask.askedAt + 10,
              text: "Subagent BBPLUGINS-10",
            }),
          ],
        }),
        assistantRow("turn_present", {
          seq: 12,
          createdAt: ask.askedAt + 50,
          text: "Ready to ship BBPLUGINS-10 (PR #297).",
        }),
        systemRow("turn_present", {
          seq: 13,
          createdAt: ask.askedAt + 55,
          systemKind: "operation",
          operationKind: "reasoning",
          status: "completed",
        }),
      ],
    });

    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
      lastAssistantText: "Ready to ship BBPLUGINS-10 (PR #297).",
    } as never);

    expect(host.timelineCalls).toHaveLength(1);
    expect(host.timelineCalls[0]?.includeNestedRows).toBe("false");
    expect(host.timelineCalls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(12);

    // Queue item exposes messageSeq and captainProjectId so the banner links to the message.
    const asks = (await host.callRpc("asks", { captainId })) as {
      items: {
        id: string;
        task: string | null;
        messageSeq?: number | null;
        captainProjectId?: string | null;
      }[];
    };
    const itemAfter = asks.items[0]!;
    expect(itemAfter.messageSeq).toBe(12);
    expect(itemAfter.captainProjectId).toBe(captainHomeProject);
    expect(
      buildShipLinks({
        captainId,
        captainProjectId: itemAfter.captainProjectId,
        messageSeq: itemAfter.messageSeq,
        taskKey: itemAfter.task,
        summary: beforeIdle.summary,
      }).review,
    ).toEqual({
      kind: "message",
      projectId: captainHomeProject,
      threadId: captainId,
      seq: 12,
    });

    // Subsequent unrelated thread.idle NEVER rescans or overwrites seq 12.
    host.timelines.get(captainId)!.rows.push(
      turnRow("turn_later", {
        status: "completed",
        seqStart: 20,
        seqEnd: 21,
        startedAt: ask.askedAt + 5_000,
        completedAt: ask.askedAt + 5_200,
      }),
      assistantRow("turn_later", {
        seq: 22,
        createdAt: ask.askedAt + 5_100,
        text: "Later routine mentioning BBPLUGINS-10",
      }),
    );
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
      lastAssistantText: "Later routine mentioning BBPLUGINS-10",
    } as never);

    expect(host.timelineCalls).toHaveLength(1);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(12);
  });

  test("unmatched first completed turn permanently stores MESSAGE_SEQ_NONE so later unrelated turns never relink or rescan", async () => {
    const host = await captainHost({ shipData: makeProvider() });
    const captainId = await newCaptain(host);
    writeRepoDoc(host, captainId, "smsunarto/bb-plugins");

    const task = host.addTask("BBPLUGINS-13", {
      title: "Unmatched turn test",
      description: "Target branch: main\nRemote: direct ship",
    });
    const impl = host.addThread({
      id: "thr_impl13",
      parentThreadId: captainId,
      environmentBranchName: "scott/unmatched",
    });
    host.attach(task.id, impl.id, "Implement");

    const verdict = await host.harness.behavior.runCli(
      ["verdict", "BBPLUGINS-13", "review", "passed", "--head", HEAD, "--ship", "--json"],
      { threadId: captainId },
    );
    expect(verdict.exitCode).toBe(0);
    const ask = host.server.store.ask("a1")!;

    // First completed turn does NOT name BBPLUGINS-13 or a1.
    host.timelines.set(captainId, {
      rows: [
        turnRow("turn_1", {
          status: "completed",
          seqStart: 10,
          seqEnd: 11,
          startedAt: ask.askedAt - 50,
          completedAt: ask.askedAt + 50,
        }),
        assistantRow("turn_1", {
          seq: 12,
          createdAt: ask.askedAt + 40,
          text: "Ship ask is open in the banner.",
        }),
      ],
    });
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
    } as never);

    expect(host.timelineCalls).toHaveLength(1);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(MESSAGE_SEQ_NONE);

    // Public asks RPC exposes task-page fallback (undefined), never -1.
    const asks = (await host.callRpc("asks", { captainId })) as {
      items: { id: string; messageSeq?: number | null }[];
    };
    expect(asks.items[0]?.messageSeq).toBeUndefined();

    // Later unrelated turn mentions BBPLUGINS-13 -> must NOT rescan or relink!
    host.timelines.get(captainId)!.rows.push(
      turnRow("turn_2", {
        status: "completed",
        seqStart: 30,
        seqEnd: 31,
        startedAt: ask.askedAt + 10_000,
        completedAt: ask.askedAt + 10_100,
      }),
      assistantRow("turn_2", {
        seq: 32,
        createdAt: ask.askedAt + 10_080,
        text: "Routine: BBPLUGINS-13 is still snoozed; moving on.",
      }),
    );
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
    } as never);

    expect(host.timelineCalls).toHaveLength(1);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(MESSAGE_SEQ_NONE);
  });

  test("coalesces concurrent thread.idle events and passes lifetime.signal", async () => {
    const host = await captainHost({ shipData: makeProvider() });
    const captainId = await newCaptain(host);
    writeRepoDoc(host, captainId, "smsunarto/bb-plugins");

    const task = host.addTask("BBPLUGINS-14", {
      title: "Coalesce idle test",
      description: "Target branch: main\nRemote: direct ship",
    });
    const impl = host.addThread({
      id: "thr_impl14",
      parentThreadId: captainId,
      environmentBranchName: "scott/coalesce",
    });
    host.attach(task.id, impl.id, "Implement");

    const verdict = await host.harness.behavior.runCli(
      ["verdict", "BBPLUGINS-14", "review", "passed", "--head", HEAD, "--ship", "--json"],
      { threadId: captainId },
    );
    expect(verdict.exitCode).toBe(0);
    const ask = host.server.store.ask("a1")!;

    // First pass sees a failed turn (so a1 remains null); while held, two more idles arrive.
    // The coalesced loop must run exactly 1 follow-up pass (2 timeline calls total, not 3)
    // and link a1 once the recovered turn completes.
    host.timelines.set(captainId, {
      rows: [
        turnRow("turn_err", {
          status: "error",
          seqStart: 10,
          seqEnd: 11,
          startedAt: ask.askedAt + 10,
          completedAt: ask.askedAt + 20,
        }),
      ],
    });
    const gate = deferred();
    const firstCallStarted = deferred();
    host.timelineHold.gate = gate.promise;
    host.timelineHold.onCall = () => {
      if (host.timelineCalls.length === 1) {
        firstCallStarted.resolve();
      } else if (host.timelineCalls.length === 2) {
        host.timelines.set(captainId, {
          rows: [
            turnRow("turn_ok", {
              status: "completed",
              seqStart: 20,
              seqEnd: 21,
              startedAt: ask.askedAt + 50,
              completedAt: ask.askedAt + 80,
            }),
            assistantRow("turn_ok", {
              seq: 22,
              createdAt: ask.askedAt + 75,
              text: "Ready to ship BBPLUGINS-14.",
            }),
          ],
        });
      }
    };

    const idle1 = host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
    } as never);
    await firstCallStarted.promise;

    // Two concurrent idles arrive while the first timeline call is still in flight.
    const idle2 = host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
    } as never);
    const idle3 = host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
    } as never);

    // Still only 1 in-flight timeline read while held!
    expect(host.timelineCalls).toHaveLength(1);
    const observedSignal = host.timelineCalls[0]?.signal;
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(observedSignal?.aborted).toBe(false);

    host.timelineHold.gate = null;
    gate.resolve();
    await Promise.all([idle1, idle2, idle3]);

    // Call 1 saw turn_err; idle2 + idle3 coalesced into exactly 1 follow-up call (call 2).
    expect(host.timelineCalls).toHaveLength(2);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(22);

    // Plugin reload aborts the previous lifetime.signal.
    await host.reload();
    expect(observedSignal?.aborted).toBe(true);
  });

  test("Direct path returns pinned GitHub compare link with zero cross-plugin RPCs", async () => {
    const host = await captainHost({ shipData: makeProvider() });
    const captainId = await newCaptain(host);
    writeRepoDoc(host, captainId, "smsunarto/bb-plugins");

    const task = host.addTask("BBPLUGINS-11", {
      title: "Direct ship change",
      description: "Target branch: main\nRemote: direct ship",
    });
    const impl = host.addThread({
      id: "thr_impl11",
      parentThreadId: captainId,
      environmentBranchName: "scott/direct-work",
    });
    host.attach(task.id, impl.id, "Implement");

    const verdict = await host.harness.behavior.runCli(
      ["verdict", "BBPLUGINS-11", "review", "passed", "--head", HEAD, "--ship", "--json"],
      { threadId: captainId },
    );
    expect(verdict.exitCode).toBe(0);

    const asks = (await host.callRpc("asks", { captainId })) as {
      items: {
        id: string;
        task: string | null;
        messageSeq?: number | null;
        captainProjectId?: string | null;
      }[];
    };
    const item = asks.items[0]!;
    const review = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;
    expect(
      buildShipLinks({
        captainId,
        captainProjectId: item.captainProjectId,
        messageSeq: item.messageSeq,
        taskKey: item.task,
        summary: review.summary,
      }),
    ).toEqual({
      sourceControl: {
        kind: "external",
        href: `https://github.com/smsunarto/bb-plugins/compare/main...${HEAD}`,
        label: `main...${HEAD.slice(0, 7)}`,
      },
      review: {
        kind: "task",
        taskKey: "BBPLUGINS-11",
        href: "/plugins/scott-tasks/tasks/task/BBPLUGINS-11",
      },
    });
  });

  test("evict bumps generation and drops inFlightReview so a stale in-flight shipReview cannot poison cache or override persisted seq", async () => {
    let checksCallCount = 0;
    let releaseFirstChecks!: () => void;
    const firstChecksStarted = new Promise<void>((resolve) => {
      releaseFirstChecks = resolve;
    });
    let resolveDeferredChecks!: (value: {
      status: "passed";
      passed: number;
      pending: number;
      failed: number;
      total: number;
      items: [];
    }) => void;
    const deferredChecks = new Promise<{
      status: "passed";
      passed: number;
      pending: number;
      failed: number;
      total: number;
      items: [];
    }>((resolve) => {
      resolveDeferredChecks = resolve;
    });

    const host = await captainHost({
      shipData: makeProvider({
        async readChecks() {
          checksCallCount += 1;
          // Call 1 is captureSnapshot during verdict --ship; call 2 is the in-flight shipReview!
          if (checksCallCount === 2) {
            releaseFirstChecks();
            return deferredChecks;
          }
          return { status: "passed", passed: 2, pending: 0, failed: 0, total: 2, items: [] };
        },
      }),
    });
    const captainId = await newCaptain(host);
    writeRepoDoc(host, captainId, "smsunarto/bb-plugins");

    const task = host.addTask("BBPLUGINS-12", {
      title: "Evict race test",
      description: "Target branch: main\nRemote: direct ship",
    });
    const impl = host.addThread({
      id: "thr_impl12",
      parentThreadId: captainId,
      environmentBranchName: "scott/race",
    });
    host.attach(task.id, impl.id, "Implement");

    const verdict = await host.harness.behavior.runCli(
      ["verdict", "BBPLUGINS-12", "review", "passed", "--head", HEAD, "--ship", "--json"],
      { threadId: captainId },
    );
    expect(verdict.exitCode).toBe(0);
    const ask = host.server.store.ask("a1")!;

    // Start first shipReview while messageSeq is still null; wait until its readChecks is in-flight.
    const staleInFlight = host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    }) as Promise<ShipReviewResult>;
    await firstChecksStarted;

    // While first shipReview is still in-flight, Captain finishes its presenting reply.
    host.timelines.set(captainId, {
      rows: [
        turnRow("turn_present", {
          status: "completed",
          seqStart: 30,
          seqEnd: 32,
          startedAt: ask.askedAt - 50,
          completedAt: ask.askedAt + 120,
        }),
        assistantRow("turn_present", {
          seq: 33,
          createdAt: ask.askedAt + 100,
          text: "Presenting BBPLUGINS-12 for ship.",
        }),
      ],
    });
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
      lastAssistantText: "Presenting BBPLUGINS-12 for ship.",
    } as never);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(33);

    // A fresh shipReview immediately after idle starts a new request (does NOT join staleInFlight).
    const freshReview = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;
    expect(checksCallCount).toBe(3);
    expect(freshReview.summary?.checks.status).toBe("passed");

    // Finishing the stale first in-flight request does NOT overwrite reviewCache.
    resolveDeferredChecks({
      status: "passed",
      passed: 99,
      pending: 0,
      failed: 0,
      total: 99,
      items: [],
    });
    await staleInFlight;

    const cachedAfterStaleSettled = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;
    expect(cachedAfterStaleSettled.summary?.checks.passed).toBe(2);
  });
});
