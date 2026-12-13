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
import { EMPTY_CHECKS, parseExactHeadPullRequest, type ShipDataProvider } from "./ship-data.ts";
import {
  extractCompletedTimelineTurns,
  matchesAskMessage,
  resolveShipAskMessageFromTimeline,
  type TimelineRowLike,
  type TimelineSnapshotLike,
} from "./ship-links.ts";
import { MESSAGE_SEQ_NONE, visibleMessageSeq } from "./store.ts";
import { captainSession, deferred } from "../../test/test-host.ts";

const HEAD = "a".repeat(40);
const OTHER_HEAD = "f".repeat(40);
const MERGE_BASE = "b".repeat(40);
const REPO = "smsunarto/bb-plugins";
const PASSED_CHECKS = {
  status: "passed" as const,
  passed: 2,
  pending: 0,
  failed: 0,
  total: 2,
  items: [],
};

const SAMPLE_PR: ShipPullRequest = {
  number: 297,
  title: "Ship-ask links",
  url: `https://github.com/${REPO}/pull/297`,
  state: "open",
  baseBranch: "main",
  headSha: HEAD,
  headBranch: "scott/bbp-185",
  headOwner: "smsunarto",
};

const makeProvider = (overrides: Partial<ShipDataProvider> = {}): ShipDataProvider => ({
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
  }),
  readChecks: async () => PASSED_CHECKS,
  readBranchHead: async () => HEAD,
  ...overrides,
});

type Row = TimelineRowLike & Record<string, unknown>;
type RowStatus = "completed" | "error" | "interrupted" | "pending";
type AskItem = {
  id: string;
  task: string | null;
  messageSeq?: number | null;
  captainProjectId?: string | null;
};

const row = (
  id: string,
  kind: string,
  turnId: string | null,
  seq: number,
  createdAt: number,
  extra: Record<string, unknown> = {},
  suppress?: boolean,
): Row => ({
  id,
  kind,
  turnId,
  sourceSeqStart: seq,
  sourceSeqEnd: seq,
  startedAt: createdAt,
  createdAt,
  ...extra,
  ...(suppress ? { presentation: { suppress: true } } : {}),
});
const turnRow = (
  turnId: string,
  start: number,
  end: number,
  startedAt: number,
  completedAt: number | null,
  extra: { status?: RowStatus; children?: unknown[] | null } = {},
): Row =>
  row(`root:thr_cap:${turnId}:turn`, "turn", turnId, start, completedAt ?? startedAt, {
    sourceSeqEnd: end,
    startedAt,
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
): Row =>
  row(
    `root:msg_${seq}`,
    "conversation",
    turnId,
    seq,
    createdAt,
    {
      role: "assistant",
      messageSeq: seq,
      startedAt: extra.startedAt ?? createdAt - 5,
      text,
      ...(extra.parentToolCallId === undefined ? {} : { parentToolCallId: extra.parentToolCallId }),
    },
    extra.suppress,
  );
const systemRow = (
  turnId: string | null,
  seq: number,
  createdAt: number,
  systemKind: "error" | "operation" | "debug" | "reconnect",
  extra: { operationKind?: string; status?: RowStatus | null; suppress?: boolean } = {},
): Row =>
  row(
    `root:sys_${seq}`,
    "system",
    turnId,
    seq,
    createdAt,
    {
      systemKind,
      ...(extra.operationKind === undefined ? {} : { operationKind: extra.operationKind }),
      status: extra.status ?? null,
      title: extra.operationKind ?? systemKind,
      detail: null,
    },
    extra.suppress,
  );
const workRow = (
  turnId: string,
  seq: number,
  createdAt: number,
  extra: {
    workKind?: string;
    status?: RowStatus;
    suppress?: boolean;
    childRows?: unknown[] | null;
  } = {},
): Row =>
  row(
    `root:work_${seq}`,
    "work",
    turnId,
    seq,
    createdAt,
    {
      workKind: extra.workKind ?? "command",
      status: extra.status ?? "completed",
      ...(extra.childRows === undefined ? {} : { childRows: extra.childRows }),
    },
    extra.suppress,
  );

const scLink = (patch: Partial<Parameters<typeof buildSourceControlLink>[0]>) =>
  buildSourceControlLink({
    path: "pr",
    head: HEAD,
    targetBranch: "main",
    repo: REPO,
    pr: null,
    sourceControlKey: null,
    ...patch,
  });

/** Start a Captain session with BBPLUGINS repo doc, an attached Implement thread, and an open ship ask. */
async function shipAskSession(
  key: string,
  opts: {
    title?: string;
    branch?: string;
    direct?: boolean;
    provider?: Partial<ShipDataProvider>;
  } = {},
) {
  const session = await captainSession({ shipData: makeProvider(opts.provider) });
  const { host, captainId, as, rpc } = session;
  const dir = join(host.storageRoot, captainId, "repos");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "BBPLUGINS.md"), `Repo: ${REPO}\n`);
  const task = host.addTask(key, {
    title: opts.title ?? key,
    ...(opts.direct ? { description: "Target branch: main\nRemote: direct ship" } : {}),
  });
  const impl = host.addThread({
    id: `thr_impl_${key}`,
    parentThreadId: captainId,
    environmentBranchName: opts.branch ?? `scott/${key.toLowerCase()}`,
  });
  host.attach(task.id, impl.id, "Implement");
  expect(
    (await as(["verdict", key, "review", "passed", "--head", HEAD, "--ship", "--json"])).exitCode,
  ).toBe(0);
  const ask = host.server.store.ask("a1")!;
  const firstAsk = async () => (await rpc<{ items: AskItem[] }>("asks", { captainId })).items[0]!;
  const review = () => rpc<ShipReviewResult>("shipReview", { captainId, askId: "a1" });
  const links = (item: AskItem, summary: ShipReviewResult["summary"]) =>
    buildShipLinks({
      captainId,
      captainProjectId: item.captainProjectId,
      messageSeq: item.messageSeq,
      taskKey: item.task,
      summary,
    });
  const idle = (lastAssistantText?: string) =>
    host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
      ...(lastAssistantText === undefined ? {} : { lastAssistantText }),
    } as never);
  const setRows = (rows: Row[]) => host.timelines.set(captainId, { rows });
  const pushRows = (...rows: Row[]) => host.timelines.get(captainId)!.rows.push(...rows);
  const askSeq = () => host.server.store.ask("a1")?.messageSeq;
  return { ...session, ask, firstAsk, review, links, idle, setRows, pushRows, askSeq };
}

describe("ship-links pure helpers, URL encoding, and schemas", () => {
  test("sourceControlReviewUrl double-encodes ChangeKey for Source Control's navPanel route", () => {
    const key = `gh:${REPO}:smsunarto:scott/bbp-185`;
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
      `gh:${REPO}:smsunarto:Scott/BBP-185`,
    );
    expect(
      derivePrChangeKey({
        repo: REPO,
        pr: { ...sameRepo, headOwner: "Contributor-Fork", headBranch: "fix/issue-1" },
      }),
    ).toBe(`gh:${REPO}:contributor-fork:fix/issue-1`);

    const invalid: [string, string, Partial<ShipPullRequest>][] = [
      ["missing headOwner", "basecamp/omarchy", { headOwner: undefined }],
      ["null headOwner", "basecamp/omarchy", { headOwner: null }],
      ["blank headOwner", "basecamp/omarchy", { headOwner: "   " }],
      ["missing headBranch", REPO, { headBranch: undefined }],
      ["null headBranch", REPO, { headBranch: null }],
      ["empty headBranch", REPO, { headBranch: "" }],
      ["traversal repo", "owner/repo/../../settings", {}],
      ["colon in headBranch", REPO, { headBranch: "bad:branch" }],
      ["colon in headOwner", REPO, { headOwner: "bad:owner" }],
    ];
    for (const [label, repo, patch] of invalid) {
      expect(derivePrChangeKey({ repo, pr: { ...sameRepo, ...patch } }), label).toBeNull();
    }
  });

  test("parseExactHeadPullRequest handles unrelated deleted-fork PRs and normalizes empty head fields to null", () => {
    const rawPr = (number: number, patch: Record<string, unknown>) => ({
      number,
      title: `PR ${number}`,
      url: `https://github.com/${REPO}/pull/${number}`,
      state: "OPEN",
      isDraft: false,
      baseRefName: "main",
      ...patch,
    });
    const raw = JSON.stringify([
      rawPr(101, {
        title: "Old deleted-fork PR",
        headRefOid: OTHER_HEAD,
        headRefName: "",
        headRepositoryOwner: { id: "", login: "" },
      }),
      rawPr(102, {
        title: "Deleted-fork with nulls",
        headRefOid: "c".repeat(40),
        headRefName: null,
        headRepositoryOwner: { id: null, login: null },
      }),
      rawPr(300, {
        title: "Target PR",
        isDraft: true,
        headRefOid: HEAD,
        headRefName: "scott/bbp-185",
        headRepositoryOwner: { id: "MDQ6VXNlcjE=", login: "smsunarto" },
      }),
    ]);

    expect(parseExactHeadPullRequest(raw, HEAD)).toEqual({
      number: 300,
      title: "Target PR",
      url: `https://github.com/${REPO}/pull/300`,
      state: "draft",
      baseBranch: "main",
      headSha: HEAD,
      headBranch: "scott/bbp-185",
      headOwner: "smsunarto",
    });

    const deletedFork = parseExactHeadPullRequest(raw, OTHER_HEAD);
    expect(deletedFork).toEqual({
      number: 101,
      title: "Old deleted-fork PR",
      url: `https://github.com/${REPO}/pull/101`,
      state: "open",
      baseBranch: "main",
      headSha: OTHER_HEAD,
    });
    expect(scLink({ head: OTHER_HEAD, pr: deletedFork })).toEqual({
      kind: "external",
      href: `https://github.com/${REPO}/pull/101`,
      label: "PR #101",
    });
  });

  test("githubCompareUrl, threadMessageUrl, taskDetailUrl and schemas validate and encode safely", () => {
    expect(githubCompareUrl(REPO, "release/1.0", HEAD)).toBe(
      `https://github.com/${REPO}/compare/release%2F1.0...${HEAD}`,
    );
    for (const [label, repo, base, head] of [
      ["traversal repo", "owner/repo/../../settings", "main", HEAD],
      ["dotdot repo", "owner/..", "main", HEAD],
      ["empty base", REPO, "", HEAD],
      ["empty head", REPO, "main", ""],
    ] as const) {
      expect(githubCompareUrl(repo, base, head), label).toBeNull();
    }
    expect(isSafeRepo(REPO)).toBe(true);
    expect(isSafeRepo("owner/repo/../../settings")).toBe(false);
    expect(isSafeRepo("-owner/repo")).toBe(false);

    expect(threadMessageUrl("proj_a/b", "thr_cap#1", 42)).toBe(
      "/projects/proj_a%2Fb/threads/thr_cap%231#msg=42",
    );
    expect(threadMessageUrl("proj_personal", "thr_cap1", 7)).toBe("/threads/thr_cap1#msg=7");
    expect(threadMessageUrl(null, "thr_cap1", 0)).toBe("/threads/thr_cap1#msg=0");
    expect(taskDetailUrl("BBP/185#1")).toBe("/plugins/scott-tasks/tasks/task/BBP%2F185%231");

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
      checks: EMPTY_CHECKS,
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
      url: `https://github.com/${REPO}/pull/300`,
    };
    expect(scLink({ pr })).toEqual({
      kind: "change",
      key: `gh:${REPO}:smsunarto:scott/bbp-185`,
      href: sourceControlReviewUrl(`gh:${REPO}:smsunarto:scott/bbp-185`),
      label: "PR #300",
    });

    for (const [label, repo, patch] of [
      ["null headOwner", "basecamp/omarchy", { headOwner: null }],
      ["null headBranch", REPO, { headBranch: null }],
    ] as const) {
      expect(scLink({ repo, pr: { ...pr, ...patch } }), label).toEqual({
        kind: "external",
        href: pr.url,
        label: "PR #300",
      });
    }

    expect(
      scLink({
        path: "direct",
        targetBranch: "release/1.0",
        sourceControlKey: `gh:${REPO}:smsunarto:scott/direct`,
      }),
    ).toEqual({
      kind: "external",
      href: `https://github.com/${REPO}/compare/release%2F1.0...${HEAD}`,
      label: `release/1.0...${HEAD.slice(0, 7)}`,
    });

    const reviewBase = { captainId: "thr_cap", captainProjectId: "proj_cap", taskKey: "BBP-185" };
    expect(buildReviewLink({ ...reviewBase, messageSeq: 12 })).toEqual({
      kind: "message",
      projectId: "proj_cap",
      threadId: "thr_cap",
      seq: 12,
    });
    expect([
      visibleMessageSeq(MESSAGE_SEQ_NONE),
      visibleMessageSeq(null),
      visibleMessageSeq(0),
    ]).toEqual([null, null, 0]);
    expect(buildReviewLink({ ...reviewBase, messageSeq: MESSAGE_SEQ_NONE })).toEqual({
      kind: "task",
      taskKey: "BBP-185",
      href: "/plugins/scott-tasks/tasks/task/BBP-185",
    });
    expect(
      buildShipLinks({ ...reviewBase, messageSeq: null, taskKey: null, summary: null }),
    ).toEqual({ sourceControl: null, review: null });
  });

  test("matchesAskMessage enforces word boundaries", () => {
    const match = (text: string) => matchesAskMessage(text, { askId: "a1", taskKey: "BBP-185" });
    expect(match("Ready to ship BBP-185 (ask a1).")).toBe(true);
    expect(match("Ask a10 is waiting")).toBe(false);
    expect(match("See BBP-1850 for context")).toBe(false);
  });
});

describe("timeline-based message resolution", () => {
  const ask = { id: "a1", taskKey: "BBP-185", askedAt: 1_000 };
  const resolve = (rows: Row[], timelinePage?: TimelineSnapshotLike["timelinePage"]) =>
    resolveShipAskMessageFromTimeline({ rows, ...(timelinePage ? { timelinePage } : {}) }, ask);

  test("ignores a subagent turn mid-way (nested children, delegation childRows, and parentToolCallId) and selects the top-level terminal message", () => {
    expect(
      resolve([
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
      ]),
    ).toBe(16);
  });

  test("mutation check: subagent and suppress filters reject subagent-only and suppressed-only matches", () => {
    const cases: [string, Row[]][] = [
      [
        "subagent parentToolCallId",
        [
          turnRow("turn_1", 10, 12, 900, 1_200),
          assistantRow("turn_1", 13, 1_100, "Subagent report for BBP-185", {
            parentToolCallId: "tc_sub",
          }),
        ],
      ],
      [
        "nested subagent children",
        [
          turnRow("turn_1", 10, 12, 900, 1_200, {
            children: [assistantRow("turn_sub", 11, 1_050, "Subagent report for BBP-185")],
          }),
          assistantRow("turn_1", 14, 1_150, "All clear."),
        ],
      ],
      [
        "suppressed assistant row",
        [
          turnRow("turn_1", 10, 12, 900, 1_200),
          assistantRow("turn_1", 13, 1_150, "Suppressed BBP-185 message", { suppress: true }),
        ],
      ],
    ];
    for (const [label, rows] of cases) expect(resolve(rows), label).toBe(MESSAGE_SEQ_NONE);
  });

  test("keeps terminal assistant message when followed by trailing reasoning or suppressed items", () => {
    expect(
      resolve([
        turnRow("turn_1", 10, 19, 900, 1_300),
        assistantRow("turn_1", 20, 1_200, "Ready to ship BBP-185."),
        systemRow("turn_1", 21, 1_250, "operation", {
          operationKind: "reasoning",
          status: "completed",
        }),
        workRow("turn_1", 22, 1_260, { suppress: true }),
        assistantRow("turn_1", 23, 1_270, "Suppressed trailing note", { suppress: true }),
      ]),
    ).toBe(20);
  });

  test("does not count failed, interrupted, or pending turns; waits for the next completed turn", () => {
    const failed = [
      turnRow("turn_err", 10, 12, 1_010, 1_100, { status: "error" }),
      assistantRow("turn_err", 11, 1_050, "Starting BBP-185 presentation..."),
      systemRow("turn_err", 12, 1_100, "error", { status: "error" }),
    ];
    const interrupted = [
      turnRow("turn_int", 15, 17, 1_110, 1_200, { status: "interrupted" }),
      assistantRow("turn_int", 16, 1_150, "Partial BBP-185"),
    ];
    const pending = [
      workRow("turn_pend", 20, 1_250, { status: "pending" }),
      assistantRow("turn_pend", 21, 1_260, "Streaming BBP-185"),
    ];
    expect(extractCompletedTimelineTurns({ rows: failed })).toEqual([]);
    for (const [label, rows] of [
      ["failed turn", failed],
      ["interrupted turn", interrupted],
      ["pending turn", pending],
    ] as const) {
      expect(resolve(rows), label).toBeNull();
    }

    expect(
      resolve([
        ...failed,
        ...interrupted,
        turnRow("turn_ok", 30, 34, 1_300, 1_400),
        assistantRow("turn_ok", 35, 1_390, "Ready to ship BBP-185."),
      ]),
    ).toBe(35);
  });

  test("resolves to the presenting message when a completed turn contains a failed tool call (both flat and collapse display)", () => {
    expect(
      resolve([
        assistantRow("turn_1", 10, 1_020, "Mid-turn note about BBP-185 before command"),
        workRow("turn_1", 11, 1_040, { status: "error" }),
        assistantRow("turn_1", 12, 1_080, "Ready to ship BBP-185 (PR #305)."),
        workRow("turn_2", 20, 5_000),
        assistantRow("turn_2", 21, 5_050, "Routine check: BBP-185 still open."),
      ]),
    ).toBe(12);

    expect(
      resolve([
        turnRow("turn_1", 10, 13, 950, 1_100, {
          children: [workRow("turn_1", 11, 1_030, { status: "error" })],
        }),
        workRow("turn_1", 12, 1_050, { status: "error" }),
        assistantRow("turn_1", 14, 1_090, "Ready to ship BBP-185 (PR #305)."),
        turnRow("turn_2", 20, 21, 5_000, 5_100),
        assistantRow("turn_2", 22, 5_090, "Routine check: BBP-185 still open."),
      ]),
    ).toBe(14);
  });

  test("marks asks as MESSAGE_SEQ_NONE when the first completed turn omits task/ask or when the ask predates the timeline window", () => {
    expect(
      resolve([
        turnRow("turn_1", 10, 12, 950, 1_100),
        assistantRow("turn_1", 13, 1_090, "Opened a ship ask; moving on to the next task."),
        turnRow("turn_2", 20, 22, 2_000, 2_100),
        assistantRow("turn_2", 23, 2_090, "Routine check: BBP-185 is still snoozed."),
      ]),
    ).toBe(MESSAGE_SEQ_NONE);

    expect(
      resolve(
        [
          turnRow("turn_99", 900, 910, 50_000, 50_100),
          assistantRow("turn_99", 911, 50_090, "Weekly sweep: BBP-185 still open."),
        ],
        { olderCursor: { anchorId: "root:msg_899", anchorSeq: 899 } },
      ),
    ).toBe(MESSAGE_SEQ_NONE);
  });
});

describe("ship-ask link persistence, coalescing, signal, and evict race", () => {
  test("PR path derives deterministic ChangeKey, falls back to task page before idle, persists seq once on idle, and never rescans", async () => {
    const { host, captainId, ask, firstAsk, review, links, idle, setRows, pushRows, askSeq } =
      await shipAskSession("BBPLUGINS-10", {
        branch: "scott/bbp-185",
        provider: {
          readPullRequest: async () => SAMPLE_PR,
          findPullRequestForHead: async () => SAMPLE_PR,
        },
      });
    const home = host.server.store.captain(captainId)!.homeProjectId;
    expect(ask.messageSeq).toBeNull();

    const itemBefore = await firstAsk();
    expect(itemBefore).toMatchObject({ id: "a1", task: "BBPLUGINS-10", captainProjectId: home });
    expect(itemBefore.messageSeq).toBeUndefined();
    const beforeIdle = await review();
    const expectedKey = `gh:${REPO}:smsunarto:scott/bbp-185`;
    expect(links(itemBefore, beforeIdle.summary)).toEqual({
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

    setRows([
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
    ]);
    await idle("Ready to ship BBPLUGINS-10 (PR #297).");

    expect(host.timelineCalls).toHaveLength(1);
    expect(host.timelineCalls[0]?.includeNestedRows).toBe("false");
    expect(host.timelineCalls[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(askSeq()).toBe(12);

    const itemAfter = await firstAsk();
    expect(itemAfter).toMatchObject({ messageSeq: 12, captainProjectId: home });
    expect(links(itemAfter, beforeIdle.summary).review).toEqual({
      kind: "message",
      projectId: home,
      threadId: captainId,
      seq: 12,
    });

    // Subsequent unrelated thread.idle NEVER rescans or overwrites seq 12.
    pushRows(
      turnRow("turn_later", 20, 21, ask.askedAt + 5_000, ask.askedAt + 5_200),
      assistantRow("turn_later", 22, ask.askedAt + 5_100, "Later routine mentioning BBPLUGINS-10"),
    );
    await idle("Later routine mentioning BBPLUGINS-10");
    expect(host.timelineCalls).toHaveLength(1);
    expect(askSeq()).toBe(12);
  });

  test("unmatched first completed turn permanently stores MESSAGE_SEQ_NONE so later unrelated turns never relink or rescan", async () => {
    const { host, ask, firstAsk, idle, setRows, pushRows, askSeq } = await shipAskSession(
      "BBPLUGINS-13",
      { direct: true },
    );
    setRows([
      turnRow("turn_1", 10, 11, ask.askedAt - 50, ask.askedAt + 50),
      assistantRow("turn_1", 12, ask.askedAt + 40, "Ship ask is open in the banner."),
    ]);
    await idle();
    expect(host.timelineCalls).toHaveLength(1);
    expect(askSeq()).toBe(MESSAGE_SEQ_NONE);
    expect((await firstAsk()).messageSeq).toBeUndefined();

    pushRows(
      turnRow("turn_2", 30, 31, ask.askedAt + 10_000, ask.askedAt + 10_100),
      assistantRow(
        "turn_2",
        32,
        ask.askedAt + 10_080,
        "Routine: BBPLUGINS-13 is still snoozed; moving on.",
      ),
    );
    await idle();
    expect(host.timelineCalls).toHaveLength(1);
    expect(askSeq()).toBe(MESSAGE_SEQ_NONE);
  });

  test("coalesces concurrent thread.idle events and passes lifetime.signal", async () => {
    const { host, ask, idle, setRows, askSeq } = await shipAskSession("BBPLUGINS-14", {
      direct: true,
    });
    setRows([turnRow("turn_err", 10, 11, ask.askedAt + 10, ask.askedAt + 20, { status: "error" })]);
    const gate = deferred();
    const firstCallStarted = deferred();
    host.timelineHold.gate = gate.promise;
    host.timelineHold.onCall = () => {
      if (host.timelineCalls.length === 1) firstCallStarted.resolve();
      else if (host.timelineCalls.length === 2) {
        setRows([
          turnRow("turn_ok", 20, 21, ask.askedAt + 50, ask.askedAt + 80),
          assistantRow("turn_ok", 22, ask.askedAt + 75, "Ready to ship BBPLUGINS-14."),
        ]);
      }
    };

    const idle1 = idle();
    await firstCallStarted.promise;
    const idle2 = idle();
    const idle3 = idle();

    expect(host.timelineCalls).toHaveLength(1);
    const observedSignal = host.timelineCalls[0]?.signal;
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(observedSignal?.aborted).toBe(false);

    host.timelineHold.gate = null;
    gate.resolve();
    await Promise.all([idle1, idle2, idle3]);

    expect(host.timelineCalls).toHaveLength(2);
    expect(askSeq()).toBe(22);

    await host.reload();
    expect(observedSignal?.aborted).toBe(true);
  });

  test("Direct path returns pinned GitHub compare link with zero cross-plugin RPCs", async () => {
    const { firstAsk, review, links } = await shipAskSession("BBPLUGINS-11", { direct: true });
    expect(links(await firstAsk(), (await review()).summary)).toEqual({
      sourceControl: {
        kind: "external",
        href: `https://github.com/${REPO}/compare/main...${HEAD}`,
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
    const deferredChecks = deferred<typeof PASSED_CHECKS>();

    const { ask, review, idle, setRows, askSeq } = await shipAskSession("BBPLUGINS-12", {
      direct: true,
      provider: {
        readChecks: async () => {
          if (++checksCallCount === 2) {
            firstChecksStarted.resolve();
            return deferredChecks.promise;
          }
          return PASSED_CHECKS;
        },
      },
    });

    const staleInFlight = review();
    await firstChecksStarted.promise;

    setRows([
      turnRow("turn_present", 30, 32, ask.askedAt - 50, ask.askedAt + 120),
      assistantRow("turn_present", 33, ask.askedAt + 100, "Presenting BBPLUGINS-12 for ship."),
    ]);
    await idle("Presenting BBPLUGINS-12 for ship.");
    expect(askSeq()).toBe(33);

    expect((await review()).summary?.checks.status).toBe("passed");
    expect(checksCallCount).toBe(3);

    deferredChecks.resolve({ ...PASSED_CHECKS, passed: 99, total: 99 });
    await staleInFlight;

    expect((await review()).summary?.checks.passed).toBe(2);
  });
});
