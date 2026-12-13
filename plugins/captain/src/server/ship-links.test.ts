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
import { captainSession, deferred, makeShipProvider, writeDrive } from "../../test/test-host.ts";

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
const makeProvider = (overrides: Partial<ShipDataProvider> = {}) =>
  makeShipProvider({
    readChecks: async () => PASSED_CHECKS,
    readBranchHead: async () => HEAD,
    ...overrides,
  });

type Extra = Record<string, unknown>;
type Row = TimelineRowLike & Extra;
type AskItem = {
  id: string;
  task: string | null;
  messageSeq?: number | null;
  captainProjectId?: string | null;
};
const SUPPRESS = { presentation: { suppress: true } };
const row = (
  id: string,
  kind: string,
  turnId: string | null,
  seq: number,
  at: number,
  extra: Extra = {},
): Row => ({
  id,
  kind,
  turnId,
  sourceSeqStart: seq,
  sourceSeqEnd: seq,
  startedAt: at,
  createdAt: at,
  ...extra,
});
const turnRow = (id: string, seq: number, start: number, end: number | null, extra: Extra = {}) =>
  row(`root:thr_cap:${id}:turn`, "turn", id, seq, end ?? start, {
    startedAt: start,
    status: "completed",
    summaryCount: 1,
    completedAt: end,
    children: null,
    ...extra,
  });
const msg = (turnId: string | null, seq: number, at: number, text: string, extra: Extra = {}) =>
  row(`root:msg_${seq}`, "conversation", turnId, seq, at, {
    role: "assistant",
    messageSeq: seq,
    startedAt: at - 5,
    text,
    ...extra,
  });
const sys = (
  turnId: string | null,
  seq: number,
  at: number,
  systemKind: string,
  extra: Extra = {},
) =>
  row(`root:sys_${seq}`, "system", turnId, seq, at, {
    systemKind,
    status: null,
    title: extra["operationKind"] ?? systemKind,
    detail: null,
    ...extra,
  });
const work = (turnId: string, seq: number, at: number, extra: Extra = {}) =>
  row(`root:work_${seq}`, "work", turnId, seq, at, {
    workKind: "command",
    status: "completed",
    ...extra,
  });
const turn = (id: string, seq: number, start: number, end: number, text: string, extra?: Extra) => [
  turnRow(id, seq - 2, start, end, extra),
  msg(id, seq, end - 10, text),
];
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
  writeDrive(host, captainId, "repos/BBPLUGINS.md", `Repo: ${REPO}\n`);
  const task = host.addTask(key, {
    title: opts.title ?? key,
    ...(opts.direct && { description: "Target branch: main\nRemote: direct ship" }),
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
  const askTurn = (
    id: string,
    seq: number,
    dStart: number,
    dEnd: number,
    text: string,
    extra?: Extra,
  ) => turn(id, seq, ask.askedAt + dStart, ask.askedAt + dEnd, text, extra);
  return {
    ...session,
    ask,
    askTurn,
    firstAsk: async () => (await rpc<{ items: AskItem[] }>("asks", { captainId })).items[0]!,
    review: () => rpc<ShipReviewResult>("shipReview", { captainId, askId: "a1" }),
    links: (item: AskItem, summary: ShipReviewResult["summary"]) =>
      buildShipLinks({
        captainId,
        captainProjectId: item.captainProjectId,
        messageSeq: item.messageSeq,
        taskKey: item.task,
        summary,
      }),
    idle: (lastAssistantText?: string) =>
      host.harness.behavior.emitThreadEvent("thread.idle", {
        thread: { id: captainId, parentThreadId: null },
        ...(lastAssistantText !== undefined && { lastAssistantText }),
      } as never),
    setRows: (rows: Row[]) => host.timelines.set(captainId, { rows }),
    pushRows: (...rows: Row[]) => host.timelines.get(captainId)!.rows.push(...rows),
    askSeq: () => host.server.store.ask("a1")?.messageSeq,
    timelineCalls: () =>
      host.sdkCalls<{ includeNestedRows?: string; signal?: AbortSignal }>("threads.timeline"),
  };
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
    for (const [label, repo, patch] of [
      ["missing headOwner", "basecamp/omarchy", { headOwner: undefined }],
      ["null headOwner", "basecamp/omarchy", { headOwner: null }],
      ["blank headOwner", "basecamp/omarchy", { headOwner: "   " }],
      ["missing headBranch", REPO, { headBranch: undefined }],
      ["null headBranch", REPO, { headBranch: null }],
      ["empty headBranch", REPO, { headBranch: "" }],
      ["traversal repo", "owner/repo/../../settings", {}],
      ["colon in headBranch", REPO, { headBranch: "bad:branch" }],
      ["colon in headOwner", REPO, { headOwner: "bad:owner" }],
    ] as const)
      expect(derivePrChangeKey({ repo, pr: { ...sameRepo, ...patch } }), label).toBeNull();
  });

  test("parseExactHeadPullRequest handles unrelated deleted-fork PRs and normalizes empty head fields to null", () => {
    const rawPr = (number: number, patch: Extra) => ({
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
      ...SAMPLE_PR,
      number: 300,
      title: "Target PR",
      url: `https://github.com/${REPO}/pull/300`,
      state: "draft",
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
    ] as const)
      expect(githubCompareUrl(repo, base, head), label).toBeNull();
    expect([REPO, "owner/repo/../../settings", "-owner/repo"].map(isSafeRepo)).toEqual([
      true,
      false,
      false,
    ]);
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
    const summary = {
      ...shared,
      mergeBase: MERGE_BASE,
      crewBranch: "scott/fix",
      note: null,
      commits: [],
      files: [],
    };
    expect(shipSummarySchema.safeParse(summary).success).toBe(false);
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
    const key = `gh:${REPO}:smsunarto:scott/bbp-185`;
    expect(scLink({ pr })).toEqual({
      kind: "change",
      key,
      href: sourceControlReviewUrl(key),
      label: "PR #300",
    });
    for (const [label, repo, patch] of [
      ["null headOwner", "basecamp/omarchy", { headOwner: null }],
      ["null headBranch", REPO, { headBranch: null }],
    ] as const)
      expect(scLink({ repo, pr: { ...pr, ...patch } }), label).toEqual({
        kind: "external",
        href: pr.url,
        label: "PR #300",
      });
    const direct = {
      path: "direct" as const,
      targetBranch: "release/1.0",
      sourceControlKey: `gh:${REPO}:smsunarto:scott/direct`,
    };
    expect(scLink(direct)).toEqual({
      kind: "external",
      href: `https://github.com/${REPO}/compare/release%2F1.0...${HEAD}`,
      label: `release/1.0...${HEAD.slice(0, 7)}`,
    });

    const base = { captainId: "thr_cap", captainProjectId: "proj_cap", taskKey: "BBP-185" };
    expect(buildReviewLink({ ...base, messageSeq: 12 })).toEqual({
      kind: "message",
      projectId: "proj_cap",
      threadId: "thr_cap",
      seq: 12,
    });
    expect([MESSAGE_SEQ_NONE, null, 0].map(visibleMessageSeq)).toEqual([null, null, 0]);
    expect(buildReviewLink({ ...base, messageSeq: MESSAGE_SEQ_NONE })).toEqual({
      kind: "task",
      taskKey: "BBP-185",
      href: "/plugins/scott-tasks/tasks/task/BBP-185",
    });
    expect(buildShipLinks({ ...base, messageSeq: null, taskKey: null, summary: null })).toEqual({
      sourceControl: null,
      review: null,
    });
  });

  test("matchesAskMessage enforces word boundaries", () => {
    const target = { askId: "a1", taskKey: "BBP-185" };
    const texts = [
      "Ready to ship BBP-185 (ask a1).",
      "Ask a10 is waiting",
      "See BBP-1850 for context",
    ];
    expect(texts.map((t) => matchesAskMessage(t, target))).toEqual([true, false, false]);
  });
});

describe("timeline-based message resolution", () => {
  const ask = { id: "a1", taskKey: "BBP-185", askedAt: 1_000 };
  const resolve = (rows: Row[], timelinePage?: TimelineSnapshotLike["timelinePage"]) =>
    resolveShipAskMessageFromTimeline({ rows, ...(timelinePage && { timelinePage }) }, ask);
  const failedTurn = [
    turnRow("turn_err", 10, 1_010, 1_100, { status: "error" }),
    msg("turn_err", 11, 1_050, "Starting BBP-185 presentation..."),
    sys("turn_err", 12, 1_100, "error", { status: "error" }),
  ];
  const interruptedTurn = [
    turnRow("turn_int", 15, 1_110, 1_200, { status: "interrupted" }),
    msg("turn_int", 16, 1_150, "Partial BBP-185"),
  ];
  const pendingTurn = [
    work("turn_pend", 20, 1_250, { status: "pending" }),
    msg("turn_pend", 21, 1_260, "Streaming BBP-185"),
  ];

  test.each<[string, Row[], number | null]>([
    [
      "ignores a subagent turn mid-way and selects the top-level terminal message",
      [
        turnRow("turn_1", 8, 900, 1_200, {
          children: [msg("turn_sub", 11, 1_020, "Subagent nested BBP-185 summary")],
        }),
        work("turn_1", 12, 1_040, {
          workKind: "delegation",
          childRows: [msg("turn_sub", 13, 1_050, "Delegation child BBP-185 summary")],
        }),
        msg("turn_1", 14, 1_060, "Subagent top-level leaked BBP-185", {
          parentToolCallId: "tc_sub",
        }),
        msg("turn_1", 16, 1_150, "Ready to ship BBP-185 (PR #300)."),
      ],
      16,
    ],
    [
      "rejects subagent parentToolCallId-only match",
      [
        turnRow("turn_1", 10, 900, 1_200),
        msg("turn_1", 13, 1_100, "Subagent report for BBP-185", { parentToolCallId: "tc_sub" }),
      ],
      MESSAGE_SEQ_NONE,
    ],
    [
      "rejects nested subagent children-only match",
      turn("turn_1", 14, 900, 1_200, "All clear.", {
        children: [msg("turn_sub", 11, 1_050, "Subagent report for BBP-185")],
      }),
      MESSAGE_SEQ_NONE,
    ],
    [
      "rejects suppressed assistant row",
      [
        turnRow("turn_1", 10, 900, 1_200),
        msg("turn_1", 13, 1_150, "Suppressed BBP-185 message", SUPPRESS),
      ],
      MESSAGE_SEQ_NONE,
    ],
    [
      "keeps terminal assistant message when followed by trailing reasoning or suppressed items",
      [
        ...turn("turn_1", 20, 900, 1_300, "Ready to ship BBP-185."),
        sys("turn_1", 21, 1_250, "operation", { operationKind: "reasoning", status: "completed" }),
        work("turn_1", 22, 1_260, SUPPRESS),
        msg("turn_1", 23, 1_270, "Suppressed trailing note", SUPPRESS),
      ],
      20,
    ],
    ["waits on failed turn", failedTurn, null],
    ["waits on interrupted turn", interruptedTurn, null],
    ["waits on pending turn", pendingTurn, null],
    [
      "resolves after failed and interrupted turns once a turn completes",
      [
        ...failedTurn,
        ...interruptedTurn,
        ...turn("turn_ok", 35, 1_300, 1_400, "Ready to ship BBP-185."),
      ],
      35,
    ],
    [
      "resolves flat completed turn containing a failed tool call",
      [
        msg("turn_1", 10, 1_020, "Mid-turn note about BBP-185 before command"),
        work("turn_1", 11, 1_040, { status: "error" }),
        msg("turn_1", 12, 1_080, "Ready to ship BBP-185 (PR #305)."),
        work("turn_2", 20, 5_000),
        msg("turn_2", 21, 5_050, "Routine check: BBP-185 still open."),
      ],
      12,
    ],
    [
      "resolves collapsed completed turn containing a failed tool call",
      [
        turnRow("turn_1", 10, 950, 1_100, {
          children: [work("turn_1", 11, 1_030, { status: "error" })],
        }),
        work("turn_1", 12, 1_050, { status: "error" }),
        msg("turn_1", 14, 1_090, "Ready to ship BBP-185 (PR #305)."),
        ...turn("turn_2", 22, 5_000, 5_100, "Routine check: BBP-185 still open."),
      ],
      14,
    ],
    [
      "marks MESSAGE_SEQ_NONE when the first completed turn omits task/ask",
      [
        ...turn("turn_1", 13, 950, 1_100, "Opened a ship ask; moving on to the next task."),
        ...turn("turn_2", 23, 2_000, 2_100, "Routine check: BBP-185 is still snoozed."),
      ],
      MESSAGE_SEQ_NONE,
    ],
  ])("%s", (_name, rows, expected) => {
    expect(resolve(rows)).toBe(expected);
  });

  test("marks MESSAGE_SEQ_NONE when the ask predates the timeline window and excludes failed turns", () => {
    expect(
      resolve(turn("turn_99", 911, 50_000, 50_100, "Weekly sweep: BBP-185 still open."), {
        olderCursor: { anchorId: "root:msg_899", anchorSeq: 899 },
      }),
    ).toBe(MESSAGE_SEQ_NONE);
    expect(extractCompletedTimelineTurns({ rows: failedTurn })).toEqual([]);
  });
});

describe("ship-ask link persistence, coalescing, signal, and evict race", () => {
  test("PR path derives deterministic ChangeKey, falls back to task page before idle, persists seq once on idle, and never rescans", async () => {
    const s = await shipAskSession("BBPLUGINS-10", {
      branch: "scott/bbp-185",
      provider: {
        readPullRequest: async () => SAMPLE_PR,
        findPullRequestForHead: async () => SAMPLE_PR,
      },
    });
    const home = s.host.server.store.captain(s.captainId)!.homeProjectId;
    expect(s.ask.messageSeq).toBeNull();

    const itemBefore = await s.firstAsk();
    expect(itemBefore).toMatchObject({ id: "a1", task: "BBPLUGINS-10", captainProjectId: home });
    expect(itemBefore.messageSeq).toBeUndefined();
    const beforeIdle = await s.review();
    const expectedKey = `gh:${REPO}:smsunarto:scott/bbp-185`;
    expect(s.links(itemBefore, beforeIdle.summary)).toEqual({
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
    expect(s.timelineCalls()).toHaveLength(0);

    s.setRows([
      ...s.askTurn("turn_old", 5, -900, -500, "Earlier BBPLUGINS-10 note"),
      ...s.askTurn("turn_present", 12, -100, 60, "Ready to ship BBPLUGINS-10 (PR #297).", {
        children: [msg("turn_sub", 9, s.ask.askedAt + 10, "Subagent BBPLUGINS-10")],
      }),
      sys("turn_present", 13, s.ask.askedAt + 55, "operation", {
        operationKind: "reasoning",
        status: "completed",
      }),
    ]);
    await s.idle("Ready to ship BBPLUGINS-10 (PR #297).");

    expect(s.timelineCalls()).toHaveLength(1);
    expect(s.timelineCalls()[0]?.includeNestedRows).toBe("false");
    expect(s.timelineCalls()[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(s.askSeq()).toBe(12);

    const itemAfter = await s.firstAsk();
    expect(itemAfter).toMatchObject({ messageSeq: 12, captainProjectId: home });
    expect(s.links(itemAfter, beforeIdle.summary).review).toEqual({
      kind: "message",
      projectId: home,
      threadId: s.captainId,
      seq: 12,
    });

    // Subsequent unrelated thread.idle NEVER rescans or overwrites seq 12.
    s.pushRows(
      ...s.askTurn("turn_later", 22, 5_000, 5_200, "Later routine mentioning BBPLUGINS-10"),
    );
    await s.idle("Later routine mentioning BBPLUGINS-10");
    expect(s.timelineCalls()).toHaveLength(1);
    expect(s.askSeq()).toBe(12);
  });

  test("unmatched first completed turn permanently stores MESSAGE_SEQ_NONE so later unrelated turns never relink or rescan", async () => {
    const s = await shipAskSession("BBPLUGINS-13", { direct: true });
    s.setRows(s.askTurn("turn_1", 12, -50, 50, "Ship ask is open in the banner."));
    await s.idle();
    expect(s.timelineCalls()).toHaveLength(1);
    expect(s.askSeq()).toBe(MESSAGE_SEQ_NONE);
    expect((await s.firstAsk()).messageSeq).toBeUndefined();

    s.pushRows(
      ...s.askTurn(
        "turn_2",
        32,
        10_000,
        10_100,
        "Routine: BBPLUGINS-13 is still snoozed; moving on.",
      ),
    );
    await s.idle();
    expect(s.timelineCalls()).toHaveLength(1);
    expect(s.askSeq()).toBe(MESSAGE_SEQ_NONE);
  });

  test("coalesces concurrent thread.idle events and passes lifetime.signal", async () => {
    const s = await shipAskSession("BBPLUGINS-14", { direct: true });
    s.setRows([
      turnRow("turn_err", 10, s.ask.askedAt + 10, s.ask.askedAt + 20, { status: "error" }),
    ]);
    const gate = deferred();
    const firstCallStarted = deferred();
    s.host.timelineHold.gate = gate.promise;
    s.host.timelineHold.onCall = () => {
      if (s.timelineCalls().length === 1) firstCallStarted.resolve();
      else if (s.timelineCalls().length === 2)
        s.setRows(s.askTurn("turn_ok", 22, 50, 80, "Ready to ship BBPLUGINS-14."));
    };

    const idle1 = s.idle();
    await firstCallStarted.promise;
    const [idle2, idle3] = [s.idle(), s.idle()];
    expect(s.timelineCalls()).toHaveLength(1);
    const observedSignal = s.timelineCalls()[0]?.signal;
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(observedSignal?.aborted).toBe(false);

    s.host.timelineHold.gate = null;
    gate.resolve();
    await Promise.all([idle1, idle2, idle3]);
    expect(s.timelineCalls()).toHaveLength(2);
    expect(s.askSeq()).toBe(22);

    await s.host.reload();
    expect(observedSignal?.aborted).toBe(true);
  });

  test("Direct path returns pinned GitHub compare link with zero cross-plugin RPCs", async () => {
    const s = await shipAskSession("BBPLUGINS-11", { direct: true });
    expect(s.links(await s.firstAsk(), (await s.review()).summary)).toEqual({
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
    const s = await shipAskSession("BBPLUGINS-12", {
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

    const staleInFlight = s.review();
    await firstChecksStarted.promise;

    s.setRows(s.askTurn("turn_present", 33, -50, 120, "Presenting BBPLUGINS-12 for ship."));
    await s.idle("Presenting BBPLUGINS-12 for ship.");
    expect(s.askSeq()).toBe(33);

    expect((await s.review()).summary?.checks.status).toBe("passed");
    expect(checksCallCount).toBe(3);

    deferredChecks.resolve({ ...PASSED_CHECKS, passed: 99, total: 99 });
    await staleInFlight;
    expect((await s.review()).summary?.checks.passed).toBe(2);
  });
});
