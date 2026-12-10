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
import { captainSession, deferred, type CaptainHost } from "../../test/test-host.ts";

const HEAD = "a".repeat(40);
const OTHER_HEAD = "f".repeat(40);
const MERGE_BASE = "b".repeat(40);

const SAMPLE_PR: ShipPullRequest = {
  number: 297,
  title: "Ship-ask links",
  url: "https://github.com/smsunarto/bb-plugins/pull/297",
  state: "open",
  baseBranch: "main",
  headSha: HEAD,
  headBranch: "scott/bbp-185",
  headOwner: "smsunarto",
};

function makeProvider(overrides: Partial<ShipDataProvider> = {}): ShipDataProvider {
  return {
    readRepoInfo: async (repo) => ({
      nameWithOwner: repo,
      isFork: false,
      parent: null,
      defaultBranch: "main",
    }),
    readPullRequest: async () => null,
    findPullRequestForHead: async () => null,
    readCompare: async () => ({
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
    }),
    readFilePatch: async () => null,
    readChecks: async () => ({
      status: "passed",
      passed: 2,
      pending: 0,
      failed: 0,
      total: 2,
      items: [],
    }),
    readBranchHead: async () => HEAD,
    ...overrides,
  };
}

type Row = TimelineRowLike & Record<string, unknown>;

const turnRow = (
  turnId: string,
  seqStart: number,
  seqEnd: number,
  startedAt: number,
  completedAt: number | null,
  extra: {
    status?: "completed" | "error" | "interrupted" | "pending";
    children?: unknown[] | null;
  } = {},
): Row => ({
  id: `root:thr_cap:${turnId}:turn`,
  kind: "turn",
  turnId,
  sourceSeqStart: seqStart,
  sourceSeqEnd: seqEnd,
  startedAt,
  createdAt: completedAt ?? startedAt,
  status: extra.status ?? "completed",
  summaryCount: 1,
  completedAt,
  children: extra.children ?? null,
});

const assistantRow = (
  turnId: string | null,
  seq: number,
  createdAt: number,
  text: string,
  extra: { startedAt?: number; parentToolCallId?: string; suppress?: boolean } = {},
): Row => ({
  id: `root:msg_${seq}`,
  kind: "conversation",
  role: "assistant",
  turnId,
  messageSeq: seq,
  sourceSeqStart: seq,
  sourceSeqEnd: seq,
  startedAt: extra.startedAt ?? createdAt - 5,
  createdAt,
  text,
  ...(extra.parentToolCallId === undefined ? {} : { parentToolCallId: extra.parentToolCallId }),
  ...(extra.suppress === true ? { presentation: { suppress: true } } : {}),
});

const systemRow = (
  turnId: string | null,
  seq: number,
  createdAt: number,
  systemKind: "error" | "operation" | "debug" | "reconnect",
  extra: {
    operationKind?: string;
    status?: "completed" | "error" | "interrupted" | "pending" | null;
    suppress?: boolean;
  } = {},
): Row => ({
  id: `root:sys_${seq}`,
  kind: "system",
  turnId,
  sourceSeqStart: seq,
  sourceSeqEnd: seq,
  startedAt: createdAt,
  createdAt,
  systemKind,
  ...(extra.operationKind === undefined ? {} : { operationKind: extra.operationKind }),
  status: extra.status ?? null,
  title: extra.operationKind ?? systemKind,
  detail: null,
  ...(extra.suppress === true ? { presentation: { suppress: true } } : {}),
});

const workRow = (
  turnId: string,
  seq: number,
  createdAt: number,
  extra: {
    workKind?: string;
    status?: "completed" | "error" | "interrupted" | "pending";
    suppress?: boolean;
    childRows?: unknown[] | null;
  } = {},
): Row => ({
  id: `root:work_${seq}`,
  kind: "work",
  workKind: extra.workKind ?? "command",
  turnId,
  sourceSeqStart: seq,
  sourceSeqEnd: seq,
  startedAt: createdAt,
  createdAt,
  status: extra.status ?? "completed",
  ...(extra.suppress === true ? { presentation: { suppress: true } } : {}),
  ...(extra.childRows === undefined ? {} : { childRows: extra.childRows }),
});

/** Start a Captain session with BBPLUGINS repo doc, an attached Implement thread, and an open ship ask. */
async function shipAskSession(opts: {
  key: string;
  title: string;
  branch: string;
  direct?: boolean;
  provider?: Partial<ShipDataProvider>;
}) {
  const session = await captainSession({ shipData: makeProvider(opts.provider) });
  const { host, captainId, as } = session;
  const dir = join(host.storageRoot, captainId, "repos");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "BBPLUGINS.md"), "Repo: smsunarto/bb-plugins\n");
  const task = host.addTask(opts.key, {
    title: opts.title,
    ...(opts.direct ? { description: "Target branch: main\nRemote: direct ship" } : {}),
  });
  const impl = host.addThread({
    id: `thr_impl_${opts.key}`,
    parentThreadId: captainId,
    environmentBranchName: opts.branch,
  });
  host.attach(task.id, impl.id, "Implement");
  const verdict = await as([
    "verdict",
    opts.key,
    "review",
    "passed",
    "--head",
    HEAD,
    "--ship",
    "--json",
  ]);
  expect(verdict.exitCode).toBe(0);
  const ask = host.server.store.ask("a1")!;
  return { ...session, ask };
}

const emitIdle = (host: CaptainHost, captainId: string, lastAssistantText?: string) =>
  host.harness.behavior.emitThreadEvent("thread.idle", {
    thread: { id: captainId, parentThreadId: null },
    ...(lastAssistantText === undefined ? {} : { lastAssistantText }),
  } as never);

describe("ship-links pure helpers, URL encoding, and schemas", () => {
  test("sourceControlReviewUrl double-encodes ChangeKey for Source Control's navPanel route", () => {
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185";
    const url = sourceControlReviewUrl(key);
    expect(url).toBe(
      `/plugins/source-control/source-control/c/${encodeURIComponent(encodeURIComponent(key))}/overview`,
    );
    expect(decodeURIComponent(decodeURIComponent(url.split("/")[5]!))).toBe(key);
  });

  test("derivePrChangeKey requires explicit pr.headOwner and pr.headBranch and never guesses", () => {
    const sameRepo: ShipPullRequest = {
      ...SAMPLE_PR,
      headBranch: "Scott/BBP-185",
      headOwner: "SmSunarto",
    };
    expect(derivePrChangeKey({ repo: "SmSunarto/BB-Plugins", pr: sameRepo })).toBe(
      "gh:smsunarto/bb-plugins:smsunarto:Scott/BBP-185",
    );
    expect(
      derivePrChangeKey({
        repo: "smsunarto/bb-plugins",
        pr: { ...sameRepo, headOwner: "Contributor-Fork", headBranch: "fix/issue-1" },
      }),
    ).toBe("gh:smsunarto/bb-plugins:contributor-fork:fix/issue-1");

    const invalidCases: [string, string, Partial<ShipPullRequest>][] = [
      ["missing headOwner", "basecamp/omarchy", { headOwner: undefined }],
      ["null headOwner", "basecamp/omarchy", { headOwner: null }],
      ["blank headOwner", "basecamp/omarchy", { headOwner: "   " }],
      ["missing headBranch", "smsunarto/bb-plugins", { headBranch: undefined }],
      ["null headBranch", "smsunarto/bb-plugins", { headBranch: null }],
      ["empty headBranch", "smsunarto/bb-plugins", { headBranch: "" }],
      ["traversal repo", "owner/repo/../../settings", {}],
      ["colon in headBranch", "smsunarto/bb-plugins", { headBranch: "bad:branch" }],
      ["colon in headOwner", "smsunarto/bb-plugins", { headOwner: "bad:owner" }],
    ];
    for (const [label, repo, prPatch] of invalidCases) {
      expect(derivePrChangeKey({ repo, pr: { ...sameRepo, ...prPatch } }), label).toBeNull();
    }
  });

  test("parseExactHeadPullRequest handles unrelated deleted-fork PRs and normalizes empty head fields to null", () => {
    const raw = JSON.stringify([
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

    expect(parseExactHeadPullRequest(raw, HEAD)).toEqual({
      number: 300,
      title: "Target PR",
      url: "https://github.com/smsunarto/bb-plugins/pull/300",
      state: "draft",
      baseBranch: "main",
      headSha: HEAD,
      headBranch: "scott/bbp-185",
      headOwner: "smsunarto",
    });

    const deletedForkMatch = parseExactHeadPullRequest(raw, OTHER_HEAD);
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

  test("githubCompareUrl, threadMessageUrl, taskDetailUrl and schemas validate and encode safely", () => {
    expect(githubCompareUrl("smsunarto/bb-plugins", "release/1.0", HEAD)).toBe(
      `https://github.com/smsunarto/bb-plugins/compare/release%2F1.0...${HEAD}`,
    );
    for (const [label, repo, base, head] of [
      ["traversal repo", "owner/repo/../../settings", "main", HEAD],
      ["dotdot repo", "owner/..", "main", HEAD],
      ["empty base", "smsunarto/bb-plugins", "", HEAD],
      ["empty head", "smsunarto/bb-plugins", "main", ""],
    ] as const) {
      expect(githubCompareUrl(repo, base, head), label).toBeNull();
    }
    expect(isSafeRepo("smsunarto/bb-plugins")).toBe(true);
    expect(isSafeRepo("owner/repo/../../settings")).toBe(false);
    expect(isSafeRepo("-owner/repo")).toBe(false);

    expect(threadMessageUrl("proj_a/b", "thr_cap#1", 42)).toBe(
      "/projects/proj_a%2Fb/threads/thr_cap%231#msg=42",
    );
    expect(threadMessageUrl("proj_personal", "thr_cap1", 7)).toBe("/threads/thr_cap1#msg=7");
    expect(threadMessageUrl(null, "thr_cap1", 0)).toBe("/threads/thr_cap1#msg=0");
    expect(taskDetailUrl("BBP/185#1")).toBe("/plugins/scott-tasks/tasks/task/BBP%2F185%231");

    const checks = {
      status: "none" as const,
      passed: 0,
      pending: 0,
      failed: 0,
      total: 0,
      items: [],
    };
    const shared = {
      path: "direct" as const,
      head: HEAD,
      targetBranch: "main",
      repo: "owner/repo/../../settings",
      pr: null,
      verdict: "passed" as const,
      reviewRounds: 1,
      commitsTruncated: false,
      filesTruncated: false,
      totalAdditions: 0,
      totalDeletions: 0,
      checks,
      checksCapturedAt: null,
      checksStale: false,
      headMoved: null,
      unavailableReason: null,
      diffAvailable: true,
    };
    expect(
      shipSummarySchema.safeParse({
        ...shared,
        mergeBase: MERGE_BASE,
        crewBranch: "scott/fix",
        note: null,
        commits: [],
        files: [],
      }).success,
    ).toBe(false);
    expect(shipPreviewSchema.safeParse({ ...shared, commitCount: 0, fileCount: 0 }).success).toBe(
      false,
    );
  });

  test("buildSourceControlLink and buildReviewLink handle PR, fallbacks, direct compare, message, none marker, task, and null", () => {
    const pr: ShipPullRequest = {
      ...SAMPLE_PR,
      number: 300,
      url: "https://github.com/smsunarto/bb-plugins/pull/300",
    };
    expect(
      buildSourceControlLink({
        path: "pr",
        head: HEAD,
        targetBranch: "main",
        repo: "smsunarto/bb-plugins",
        pr,
        sourceControlKey: null,
      }),
    ).toEqual({
      kind: "change",
      key: "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185",
      href: sourceControlReviewUrl("gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185"),
      label: "PR #300",
    });

    for (const [label, repo, patch] of [
      ["null headOwner", "basecamp/omarchy", { headOwner: null }],
      ["null headBranch", "smsunarto/bb-plugins", { headBranch: null }],
    ] as const) {
      expect(
        buildSourceControlLink({
          path: "pr",
          head: HEAD,
          targetBranch: "main",
          repo,
          pr: { ...pr, ...patch },
          sourceControlKey: null,
        }),
        label,
      ).toEqual({ kind: "external", href: pr.url, label: "PR #300" });
    }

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
    ).toEqual({
      kind: "message",
      projectId: "proj_cap",
      threadId: "thr_cap",
      seq: 12,
    });
    expect(visibleMessageSeq(MESSAGE_SEQ_NONE)).toBeNull();
    expect(visibleMessageSeq(null)).toBeNull();
    expect(visibleMessageSeq(0)).toBe(0);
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
    ).toEqual({
      sourceControl: null,
      review: null,
    });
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
  const ask = { id: "a1", taskKey: "BBP-185", askedAt: 1_000 };

  test("ignores a subagent turn mid-way (nested children, delegation childRows, and parentToolCallId) and selects the top-level terminal message", () => {
    const timeline: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_1", 8, 15, 900, 1_200, {
          children: [assistantRow("turn_sub", 11, 1_020, "Subagent nested BBP-185 summary")],
        }),
        workRow("turn_1", 12, 1_040, {
          workKind: "delegation",
          childRows: [assistantRow("turn_sub", 13, 1_050, "Delegation child BBP-185 summary")],
        }),
        assistantRow("turn_1", 14, 1_060, "Subagent top-level leaked BBP-185", {
          parentToolCallId: "tc_sub",
        }),
        assistantRow("turn_1", 16, 1_150, "Ready to ship BBP-185 (PR #300)."),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(timeline, ask)).toBe(16);
  });

  test("mutation check: subagent and suppress filters reject subagent-only and suppressed-only matches", () => {
    const cases: [string, TimelineSnapshotLike][] = [
      [
        "subagent parentToolCallId",
        {
          rows: [
            turnRow("turn_1", 10, 12, 900, 1_200),
            assistantRow("turn_1", 13, 1_100, "Subagent report for BBP-185", {
              parentToolCallId: "tc_sub",
            }),
          ],
        },
      ],
      [
        "nested subagent children",
        {
          rows: [
            turnRow("turn_1", 10, 12, 900, 1_200, {
              children: [assistantRow("turn_sub", 11, 1_050, "Subagent report for BBP-185")],
            }),
            assistantRow("turn_1", 14, 1_150, "All clear."),
          ],
        },
      ],
      [
        "suppressed assistant row",
        {
          rows: [
            turnRow("turn_1", 10, 12, 900, 1_200),
            assistantRow("turn_1", 13, 1_150, "Suppressed BBP-185 message", { suppress: true }),
          ],
        },
      ],
    ];
    for (const [label, timeline] of cases) {
      expect(resolveShipAskMessageFromTimeline(timeline, ask), label).toBe(MESSAGE_SEQ_NONE);
    }
  });

  test("keeps terminal assistant message when followed by trailing reasoning or suppressed items", () => {
    const timeline: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_1", 10, 19, 900, 1_300),
        assistantRow("turn_1", 20, 1_200, "Ready to ship BBP-185."),
        systemRow("turn_1", 21, 1_250, "operation", {
          operationKind: "reasoning",
          status: "completed",
        }),
        workRow("turn_1", 22, 1_260, { suppress: true }),
        assistantRow("turn_1", 23, 1_270, "Suppressed trailing note", { suppress: true }),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(timeline, ask)).toBe(20);
  });

  test("does not count failed, interrupted, or pending turns; waits for the next completed turn", () => {
    const failed: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_err", 10, 12, 1_010, 1_100, { status: "error" }),
        assistantRow("turn_err", 11, 1_050, "Starting BBP-185 presentation..."),
        systemRow("turn_err", 12, 1_100, "error", { status: "error" }),
      ],
    };
    const interrupted: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_int", 15, 17, 1_110, 1_200, { status: "interrupted" }),
        assistantRow("turn_int", 16, 1_150, "Partial BBP-185"),
      ],
    };
    const pending: TimelineSnapshotLike = {
      rows: [
        workRow("turn_pend", 20, 1_250, { status: "pending" }),
        assistantRow("turn_pend", 21, 1_260, "Streaming BBP-185"),
      ],
    };
    expect(extractCompletedTimelineTurns(failed)).toEqual([]);
    for (const [label, timeline] of [
      ["failed turn", failed],
      ["interrupted turn", interrupted],
      ["pending turn", pending],
    ] as const) {
      expect(resolveShipAskMessageFromTimeline(timeline, ask), label).toBeNull();
    }

    const recovered: TimelineSnapshotLike = {
      rows: [
        ...failed.rows,
        ...interrupted.rows,
        turnRow("turn_ok", 30, 34, 1_300, 1_400),
        assistantRow("turn_ok", 35, 1_390, "Ready to ship BBP-185."),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(recovered, ask)).toBe(35);
  });

  test("resolves to the presenting message when a completed turn contains a failed tool call (both flat and collapse display)", () => {
    const flatWithFailedTool: TimelineSnapshotLike = {
      rows: [
        assistantRow("turn_1", 10, 1_020, "Mid-turn note about BBP-185 before command"),
        workRow("turn_1", 11, 1_040, { status: "error" }),
        assistantRow("turn_1", 12, 1_080, "Ready to ship BBP-185 (PR #305)."),
        workRow("turn_2", 20, 5_000),
        assistantRow("turn_2", 21, 5_050, "Routine check: BBP-185 still open."),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(flatWithFailedTool, ask)).toBe(12);

    const collapseWithFailedTool: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_1", 10, 13, 950, 1_100, {
          children: [workRow("turn_1", 11, 1_030, { status: "error" })],
        }),
        workRow("turn_1", 12, 1_050, { status: "error" }),
        assistantRow("turn_1", 14, 1_090, "Ready to ship BBP-185 (PR #305)."),
        turnRow("turn_2", 20, 21, 5_000, 5_100),
        assistantRow("turn_2", 22, 5_090, "Routine check: BBP-185 still open."),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(collapseWithFailedTool, ask)).toBe(14);
  });

  test("marks asks as MESSAGE_SEQ_NONE when the first completed turn omits task/ask or when the ask predates the timeline window", () => {
    const twoTurns: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_1", 10, 12, 950, 1_100),
        assistantRow("turn_1", 13, 1_090, "Opened a ship ask; moving on to the next task."),
        turnRow("turn_2", 20, 22, 2_000, 2_100),
        assistantRow("turn_2", 23, 2_090, "Routine check: BBP-185 is still snoozed."),
      ],
    };
    expect(resolveShipAskMessageFromTimeline(twoTurns, ask)).toBe(MESSAGE_SEQ_NONE);

    const pagedWindow: TimelineSnapshotLike = {
      rows: [
        turnRow("turn_99", 900, 910, 50_000, 50_100),
        assistantRow("turn_99", 911, 50_090, "Weekly sweep: BBP-185 still open."),
      ],
      timelinePage: { olderCursor: { anchorId: "root:msg_899", anchorSeq: 899 } },
    };
    expect(resolveShipAskMessageFromTimeline(pagedWindow, ask)).toBe(MESSAGE_SEQ_NONE);
  });
});

describe("ship-ask link persistence, coalescing, signal, and evict race", () => {
  type AskItem = {
    id: string;
    task: string | null;
    messageSeq?: number | null;
    captainProjectId?: string | null;
  };

  test("PR path derives deterministic ChangeKey, falls back to task page before idle, persists seq once on idle, and never rescans", async () => {
    const { host, captainId, rpc, ask } = await shipAskSession({
      key: "BBPLUGINS-10",
      title: "Add ship links",
      branch: "scott/bbp-185",
      provider: {
        readPullRequest: async () => SAMPLE_PR,
        findPullRequestForHead: async () => SAMPLE_PR,
      },
    });
    const captainHomeProject = host.server.store.captain(captainId)!.homeProjectId;
    expect(ask.messageSeq).toBeNull();

    const itemBefore = (await rpc<{ items: AskItem[] }>("asks", { captainId })).items[0]!;
    expect(itemBefore).toMatchObject({
      id: "a1",
      task: "BBPLUGINS-10",
      captainProjectId: captainHomeProject,
    });
    expect(itemBefore.messageSeq).toBeUndefined();
    const beforeIdle = await rpc<ShipReviewResult>("shipReview", { captainId, askId: "a1" });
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

    host.timelines.set(captainId, {
      rows: [
        turnRow("turn_old", 1, 4, ask.askedAt - 900, ask.askedAt - 500),
        assistantRow("turn_old", 5, ask.askedAt - 510, "Earlier BBPLUGINS-10 note"),
        turnRow("turn_present", 8, 11, ask.askedAt - 100, ask.askedAt + 60, {
          children: [assistantRow("turn_sub", 9, ask.askedAt + 10, "Subagent BBPLUGINS-10")],
        }),
        assistantRow("turn_present", 12, ask.askedAt + 50, "Ready to ship BBPLUGINS-10 (PR #297)."),
        systemRow("turn_present", 13, ask.askedAt + 55, "operation", {
          operationKind: "reasoning",
          status: "completed",
        }),
      ],
    });
    await emitIdle(host, captainId, "Ready to ship BBPLUGINS-10 (PR #297).");

    expect(host.timelineCalls).toHaveLength(1);
    expect(host.timelineCalls[0]?.includeNestedRows).toBe("false");
    expect(host.timelineCalls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(12);

    const itemAfter = (await rpc<{ items: AskItem[] }>("asks", { captainId })).items[0]!;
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
    ).toEqual({ kind: "message", projectId: captainHomeProject, threadId: captainId, seq: 12 });

    // Subsequent unrelated thread.idle NEVER rescans or overwrites seq 12.
    host.timelines
      .get(captainId)!
      .rows.push(
        turnRow("turn_later", 20, 21, ask.askedAt + 5_000, ask.askedAt + 5_200),
        assistantRow(
          "turn_later",
          22,
          ask.askedAt + 5_100,
          "Later routine mentioning BBPLUGINS-10",
        ),
      );
    await emitIdle(host, captainId, "Later routine mentioning BBPLUGINS-10");
    expect(host.timelineCalls).toHaveLength(1);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(12);
  });

  test("unmatched first completed turn permanently stores MESSAGE_SEQ_NONE so later unrelated turns never relink or rescan", async () => {
    const { host, captainId, rpc, ask } = await shipAskSession({
      key: "BBPLUGINS-13",
      title: "Unmatched turn test",
      branch: "scott/unmatched",
      direct: true,
    });
    host.timelines.set(captainId, {
      rows: [
        turnRow("turn_1", 10, 11, ask.askedAt - 50, ask.askedAt + 50),
        assistantRow("turn_1", 12, ask.askedAt + 40, "Ship ask is open in the banner."),
      ],
    });
    await emitIdle(host, captainId);
    expect(host.timelineCalls).toHaveLength(1);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(MESSAGE_SEQ_NONE);
    expect(
      (await rpc<{ items: AskItem[] }>("asks", { captainId })).items[0]?.messageSeq,
    ).toBeUndefined();

    host.timelines
      .get(captainId)!
      .rows.push(
        turnRow("turn_2", 30, 31, ask.askedAt + 10_000, ask.askedAt + 10_100),
        assistantRow(
          "turn_2",
          32,
          ask.askedAt + 10_080,
          "Routine: BBPLUGINS-13 is still snoozed; moving on.",
        ),
      );
    await emitIdle(host, captainId);
    expect(host.timelineCalls).toHaveLength(1);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(MESSAGE_SEQ_NONE);
  });

  test("coalesces concurrent thread.idle events and passes lifetime.signal", async () => {
    const { host, captainId, ask } = await shipAskSession({
      key: "BBPLUGINS-14",
      title: "Coalesce idle test",
      branch: "scott/coalesce",
      direct: true,
    });
    host.timelines.set(captainId, {
      rows: [turnRow("turn_err", 10, 11, ask.askedAt + 10, ask.askedAt + 20, { status: "error" })],
    });
    const gate = deferred();
    const firstCallStarted = deferred();
    host.timelineHold.gate = gate.promise;
    host.timelineHold.onCall = () => {
      if (host.timelineCalls.length === 1) firstCallStarted.resolve();
      else if (host.timelineCalls.length === 2) {
        host.timelines.set(captainId, {
          rows: [
            turnRow("turn_ok", 20, 21, ask.askedAt + 50, ask.askedAt + 80),
            assistantRow("turn_ok", 22, ask.askedAt + 75, "Ready to ship BBPLUGINS-14."),
          ],
        });
      }
    };

    const idle1 = emitIdle(host, captainId);
    await firstCallStarted.promise;
    const idle2 = emitIdle(host, captainId);
    const idle3 = emitIdle(host, captainId);

    expect(host.timelineCalls).toHaveLength(1);
    const observedSignal = host.timelineCalls[0]?.signal;
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(observedSignal?.aborted).toBe(false);

    host.timelineHold.gate = null;
    gate.resolve();
    await Promise.all([idle1, idle2, idle3]);

    expect(host.timelineCalls).toHaveLength(2);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(22);

    await host.reload();
    expect(observedSignal?.aborted).toBe(true);
  });

  test("Direct path returns pinned GitHub compare link with zero cross-plugin RPCs", async () => {
    const { captainId, rpc } = await shipAskSession({
      key: "BBPLUGINS-11",
      title: "Direct ship change",
      branch: "scott/direct-work",
      direct: true,
    });
    const item = (await rpc<{ items: AskItem[] }>("asks", { captainId })).items[0]!;
    const review = await rpc<ShipReviewResult>("shipReview", { captainId, askId: "a1" });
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
    const firstChecksStarted = deferred();
    const deferredChecks = deferred<{
      status: "passed";
      passed: number;
      pending: number;
      failed: number;
      total: number;
      items: [];
    }>();

    const { host, captainId, rpc, ask } = await shipAskSession({
      key: "BBPLUGINS-12",
      title: "Evict race test",
      branch: "scott/race",
      direct: true,
      provider: {
        readChecks: async () => {
          checksCallCount += 1;
          if (checksCallCount === 2) {
            firstChecksStarted.resolve();
            return deferredChecks.promise;
          }
          return { status: "passed", passed: 2, pending: 0, failed: 0, total: 2, items: [] };
        },
      },
    });

    const staleInFlight = rpc<ShipReviewResult>("shipReview", { captainId, askId: "a1" });
    await firstChecksStarted.promise;

    host.timelines.set(captainId, {
      rows: [
        turnRow("turn_present", 30, 32, ask.askedAt - 50, ask.askedAt + 120),
        assistantRow("turn_present", 33, ask.askedAt + 100, "Presenting BBPLUGINS-12 for ship."),
      ],
    });
    await emitIdle(host, captainId, "Presenting BBPLUGINS-12 for ship.");
    expect(host.server.store.ask("a1")?.messageSeq).toBe(33);

    const freshReview = await rpc<ShipReviewResult>("shipReview", { captainId, askId: "a1" });
    expect(checksCallCount).toBe(3);
    expect(freshReview.summary?.checks.status).toBe("passed");

    deferredChecks.resolve({
      status: "passed",
      passed: 99,
      pending: 0,
      failed: 0,
      total: 99,
      items: [],
    });
    await staleInFlight;

    expect(
      (await rpc<ShipReviewResult>("shipReview", { captainId, askId: "a1" })).summary?.checks
        .passed,
    ).toBe(2);
  });
});
