// These downstream tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: async () => ({ classified: undefined, commit: async () => {} }),
}));
import { describe, expect, test, vi } from "vite-plus/test";
import {
  buildReviewLink,
  buildSourceControlLink,
  derivePrChangeKey,
  githubCompareUrl,
  isSafeRepo,
  shipPreviewSchema,
  shipSummarySchema,
  sourceControlReviewUrl,
  threadMessageUrl,
  type ShipPullRequest,
  type ShipReviewResult,
} from "../core/ship.ts";
import { parseExactHeadPullRequest, type ShipDataProvider } from "./ship-data.ts";
import {
  extractCompletedTimelineTurns,
  matchesAskMessage,
  resolveShipAskMessageFromTimeline,
  type TimelineRowLike,
  type TimelineSnapshotLike,
} from "./ship-links.ts";
import { MESSAGE_SEQ_NONE, visibleMessageSeq } from "./store.ts";
import {
  captainSession,
  deferred,
  expectCliOk,
  makeShipProvider,
  makeShipSummary,
  timelineTurnRows,
  writeDrive,
  seedCrewRole,
  seedIssueThread,
} from "../../test/test-host.ts";

const [HEAD, OTHER_HEAD, MERGE_BASE, REPO] = [
  "a".repeat(40),
  "f".repeat(40),
  "b".repeat(40),
  "smsunarto/bb-plugins",
];
const prUrl = (n: number) => `https://github.com/${REPO}/pull/${n}`;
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
  url: prUrl(297),
  state: "open",
  baseBranch: "main",
  headSha: HEAD,
  headBranch: "scott/bbp-185",
  headOwner: "smsunarto",
};
const makeProvider = (o: Partial<ShipDataProvider> = {}) =>
  makeShipProvider({
    readChecks: async () => PASSED_CHECKS,
    readBranchHead: async () => HEAD,
    ...o,
  });

type Extra = Record<string, unknown>;
type Row = TimelineRowLike & Extra;
type AskItem = {
  taskUrl?: string | null;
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
  x?: Extra,
): Row => ({
  id,
  kind,
  turnId,
  sourceSeqStart: seq,
  sourceSeqEnd: seq,
  startedAt: at,
  createdAt: at,
  ...x,
});
const turnRow = (id: string, seq: number, start: number, end: number | null, x?: Extra) =>
  row(`root:thr_cap:${id}:turn`, "turn", id, seq, end ?? start, {
    startedAt: start,
    status: "completed",
    completedAt: end,
    ...x,
  });
const msg = (turnId: string | null, seq: number, at: number, text: string, x?: Extra) =>
  row(`root:msg_${seq}`, "conversation", turnId, seq, at, {
    role: "assistant",
    messageSeq: seq,
    startedAt: at - 5,
    text,
    ...x,
  });
const sys = (turnId: string | null, seq: number, at: number, systemKind: string, x?: Extra) =>
  row(`root:sys_${seq}`, "system", turnId, seq, at, { systemKind, status: null, ...x });
const work = (turnId: string, seq: number, at: number, x?: Extra) =>
  row(`root:work_${seq}`, "work", turnId, seq, at, { status: "completed", ...x });
const turn = (id: string, seq: number, start: number, end: number, text: string, x?: Extra) =>
  timelineTurnRows(id, seq, start, end, text, x ? { turnExtra: x } : {});
const scLink = (p: Partial<Parameters<typeof buildSourceControlLink>[0]>) =>
  buildSourceControlLink({
    path: "pr",
    head: HEAD,
    targetBranch: "main",
    repo: REPO,
    pr: null,
    sourceControlKey: null,
    ...p,
  });
const changeLink = (key: string, label: string) => ({
  kind: "change",
  key,
  href: sourceControlReviewUrl(key),
  label,
});
const extLink = (href: string, label: string) => ({ kind: "external", href, label });
const taskLink = (taskKey: string) => ({
  kind: "task",
  taskKey,
  href: `https://linear.app/team/issue/${taskKey}`,
});

/** Start a Captain session with BBP repo doc, an attached Implement thread, and an open ship ask. */
async function shipAskSession(
  key: string,
  opts: {
    title?: string;
    branch?: string;
    direct?: boolean;
    provider?: Partial<ShipDataProvider>;
  } = {},
) {
  const s = await captainSession({ shipData: makeProvider(opts.provider) });
  const { host, captainId, as, rpc } = s;
  writeDrive(host, captainId, "repos/BBP.md", `Repo: ${REPO}\n`);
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
  seedIssueThread(host.server.store, captainId, {
    threadId: impl.id,
    taskId: task.id,
    taskKey: key,
  });
  seedCrewRole(host.server.store, captainId, { threadId: impl.id });
  expectCliOk(await as(["verdict", key, "review", "passed", "--head", HEAD, "--ship", "--json"]));
  const ask = host.server.store.ask("a1")!;
  const timelineCalls = () =>
    host.sdkCalls<{ includeNestedRows?: string; signal?: AbortSignal }>("threads.timeline");
  return {
    ...s,
    ask,
    timelineCalls,
    askTurn: (id: string, seq: number, dStart: number, dEnd: number, text: string, x?: Extra) =>
      turn(id, seq, ask.askedAt + dStart, ask.askedAt + dEnd, text, x),
    firstAsk: async () => (await rpc<{ items: AskItem[] }>("asks", { captainId })).items[0]!,
    review: () => rpc<ShipReviewResult>("shipReview", { captainId, askId: "a1" }),
    links: (item: AskItem, summary: ShipReviewResult["summary"]) => ({
      sourceControl: buildSourceControlLink(summary),
      review: buildReviewLink({
        captainId,
        captainProjectId: item.captainProjectId,
        messageSeq: item.messageSeq,
        taskKey: item.task,
        taskUrl: item.taskUrl,
      }),
    }),
    idle: (lastAssistantText?: string) =>
      host.emitThread(
        "thread.idle",
        { id: captainId, parentThreadId: null },
        lastAssistantText === undefined ? undefined : { lastAssistantText },
      ),
    setRows: (rows: Row[]) => host.timelines.set(captainId, { rows }),
    pushRows: (...rows: Row[]) => host.timelines.get(captainId)!.rows.push(...rows),
    askSeq: () => host.server.store.ask("a1")?.messageSeq,
    expectSeq: (seq: number | null, calls: number) => {
      expect(timelineCalls()).toHaveLength(calls);
      expect(host.server.store.ask("a1")?.messageSeq).toBe(seq);
    },
  };
}

describe("ship-links pure helpers, URL encoding, and schemas", () => {
  test("sourceControlReviewUrl, derivePrChangeKey, and parseExactHeadPullRequest encode and normalize safely", () => {
    const key = `gh:${REPO}:smsunarto:scott/bbp-185`;
    const url = sourceControlReviewUrl(key);
    expect(url).toBe(
      `/plugins/source-control/source-control/c/${encodeURIComponent(encodeURIComponent(key))}/overview`,
    );
    expect(decodeURIComponent(decodeURIComponent(url.split("/")[5]!))).toBe(key);

    const sameRepo: ShipPullRequest = {
      ...SAMPLE_PR,
      headBranch: "Scott/BBP-185",
      headOwner: "SmSunarto",
    };
    expect(derivePrChangeKey({ repo: "SmSunarto/BB-Plugins", pr: sameRepo })).toBe(
      `gh:${REPO}:smsunarto:Scott/BBP-185`,
    );
    const forkPr = { ...sameRepo, headOwner: "Contributor-Fork", headBranch: "fix/issue-1" };
    expect(derivePrChangeKey({ repo: REPO, pr: forkPr })).toBe(
      `gh:${REPO}:contributor-fork:fix/issue-1`,
    );
    const badPrs = [
      ["missing headOwner", "basecamp/omarchy", { headOwner: undefined }],
      ["null headOwner", "basecamp/omarchy", { headOwner: null }],
      ["blank headOwner", "basecamp/omarchy", { headOwner: "   " }],
      ["missing headBranch", REPO, { headBranch: undefined }],
      ["null headBranch", REPO, { headBranch: null }],
      ["empty headBranch", REPO, { headBranch: "" }],
      ["traversal repo", "owner/repo/../../settings", {}],
      ["colon in headBranch", REPO, { headBranch: "bad:branch" }],
      ["colon in headOwner", REPO, { headOwner: "bad:owner" }],
    ] as const;
    for (const [label, repo, patch] of badPrs)
      expect(derivePrChangeKey({ repo, pr: { ...sameRepo, ...patch } }), label).toBeNull();

    const ghPr = (
      number: number,
      title: string,
      isDraft: boolean,
      headRefOid: string,
      headRefName: string | null,
      login: string | null,
      id: string | null = login,
    ) => ({
      number,
      title,
      url: prUrl(number),
      state: "OPEN",
      isDraft,
      baseRefName: "main",
      headRefOid,
      headRefName,
      headRepositoryOwner: { id, login },
    });
    const raw = JSON.stringify([
      ghPr(101, "Old deleted-fork PR", false, OTHER_HEAD, "", ""),
      ghPr(102, "Deleted-fork with nulls", false, "c".repeat(40), null, null),
      ghPr(300, "Target PR", true, HEAD, "scott/bbp-185", "smsunarto", "MDQ6VXNlcjE="),
    ]);
    expect(parseExactHeadPullRequest(raw, HEAD)).toEqual({
      ...SAMPLE_PR,
      number: 300,
      title: "Target PR",
      url: prUrl(300),
      state: "draft",
    });
    const deletedFork = parseExactHeadPullRequest(raw, OTHER_HEAD);
    expect(deletedFork).toEqual({
      number: 101,
      title: "Old deleted-fork PR",
      url: prUrl(101),
      state: "open",
      baseBranch: "main",
      headSha: OTHER_HEAD,
    });
    expect(scLink({ head: OTHER_HEAD, pr: deletedFork })).toEqual(extLink(prUrl(101), "PR #101"));
  });

  test("URL builders, schemas, link fallbacks, and word-boundary matching", () => {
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

    const summary = makeShipSummary(HEAD, {
      mergeBase: MERGE_BASE,
      repo: "owner/repo/../../settings",
      crewBranch: "scott/fix",
      commits: [],
      files: [],
    });
    const { mergeBase: _m, note: _n, commits: _c, files: _f, ...previewBase } = summary;
    expect(shipSummarySchema.safeParse(summary).success).toBe(false);
    expect(
      shipPreviewSchema.safeParse({ ...previewBase, commitCount: 0, fileCount: 0 }).success,
    ).toBe(false);

    const pr: ShipPullRequest = { ...SAMPLE_PR, number: 300, url: prUrl(300) };
    expect(scLink({ pr })).toEqual(changeLink(`gh:${REPO}:smsunarto:scott/bbp-185`, "PR #300"));
    for (const [label, repo, patch] of [
      ["null headOwner", "basecamp/omarchy", { headOwner: null }],
      ["null headBranch", REPO, { headBranch: null }],
    ] as const)
      expect(scLink({ repo, pr: { ...pr, ...patch } }), label).toEqual(extLink(pr.url, "PR #300"));
    const directSc = scLink({
      path: "direct",
      targetBranch: "release/1.0",
      sourceControlKey: `gh:${REPO}:smsunarto:scott/direct`,
    });
    expect(directSc).toEqual(
      extLink(
        `https://github.com/${REPO}/compare/release%2F1.0...${HEAD}`,
        `release/1.0...${HEAD.slice(0, 7)}`,
      ),
    );

    const base = { captainId: "thr_cap", captainProjectId: "proj_cap", taskKey: "BBP-185" };
    expect(buildReviewLink({ ...base, messageSeq: 12 })).toEqual({
      kind: "message",
      projectId: "proj_cap",
      threadId: "thr_cap",
      seq: 12,
    });
    expect([MESSAGE_SEQ_NONE, null, 0].map(visibleMessageSeq)).toEqual([null, null, 0]);
    expect(buildReviewLink({ ...base, messageSeq: MESSAGE_SEQ_NONE })).toBeNull();
    const { href } = taskLink("BBP-185");
    expect(buildReviewLink({ ...base, taskUrl: href, messageSeq: null })).toEqual(
      taskLink("BBP-185"),
    );
    expect(buildSourceControlLink(null)).toBeNull();
    expect(buildReviewLink({ ...base, messageSeq: null, taskKey: null })).toBeNull();
    const target = { askId: "a1", taskKey: "BBP-185" };
    expect(
      ["Ready to ship BBP-185 (ask a1).", "Ask a10 is waiting", "See BBP-1850 for context"].map(
        (t) => matchesAskMessage(t, target),
      ),
    ).toEqual([true, false, false]);
  });
});

describe("timeline-based message resolution", () => {
  const ask = { id: "a1", taskKey: "BBP-185", askedAt: 1_000 };
  const resolve = (rows: Row[], timelinePage?: TimelineSnapshotLike["timelinePage"]) =>
    resolveShipAskMessageFromTimeline({ rows, ...(timelinePage && { timelinePage }) }, ask);
  const m1 = (seq: number, at: number, text: string, x?: Extra) => msg("turn_1", seq, at, text, x);
  const tr1 = (seq: number, start: number, end: number, x?: Extra) =>
    turnRow("turn_1", seq, start, end, x);
  const sub = (seq: number, at: number, text: string) =>
    m1(seq, at, text, { parentToolCallId: "tc_sub" });
  const subMsg = (seq: number, at: number, text: string) => msg("turn_sub", seq, at, text);
  const errW = (seq: number, at: number) => work("turn_1", seq, at, { status: "error" });
  const failed = [
    ...timelineTurnRows("turn_err", 11, 1_010, 1_100, "Starting BBP-185 presentation...", {
      status: "error",
    }),
    sys("turn_err", 12, 1_100, "error", { status: "error" }),
  ];
  const interrupted = timelineTurnRows("turn_int", 16, 1_110, 1_200, "Partial BBP-185", {
    status: "interrupted",
  });
  const pending = [
    work("turn_pend", 20, 1_250, { status: "pending" }),
    msg("turn_pend", 21, 1_260, "Streaming BBP-185"),
  ];

  const [READY, ROUTINE] = [
    "Ready to ship BBP-185 (PR #305).",
    "Routine check: BBP-185 still open.",
  ];
  const turn2 = turn("turn_2", 22, 5_000, 5_100, ROUTINE);
  const cases: [string, Row[], number | null][] = [
    [
      "ignores a subagent turn mid-way and selects the top-level terminal message",
      [
        tr1(8, 900, 1_200, { children: [subMsg(11, 1_020, "Subagent nested BBP-185 summary")] }),
        work("turn_1", 12, 1_040, {
          workKind: "delegation",
          childRows: [subMsg(13, 1_050, "Delegation child BBP-185 summary")],
        }),
        sub(14, 1_060, "Subagent top-level leaked BBP-185"),
        m1(16, 1_150, "Ready to ship BBP-185 (PR #300)."),
      ],
      16,
    ],
    [
      "rejects subagent parentToolCallId-only match",
      [tr1(10, 900, 1_200), sub(13, 1_100, "Subagent report for BBP-185")],
      MESSAGE_SEQ_NONE,
    ],
    [
      "rejects nested subagent children-only match",
      turn("turn_1", 14, 900, 1_200, "All clear.", {
        children: [subMsg(11, 1_050, "Subagent report for BBP-185")],
      }),
      MESSAGE_SEQ_NONE,
    ],
    [
      "rejects suppressed assistant row",
      [tr1(10, 900, 1_200), m1(13, 1_150, "Suppressed BBP-185 message", SUPPRESS)],
      MESSAGE_SEQ_NONE,
    ],
    [
      "keeps terminal assistant message when followed by trailing reasoning or suppressed items",
      [
        ...turn("turn_1", 20, 900, 1_300, "Ready to ship BBP-185."),
        sys("turn_1", 21, 1_250, "operation", { operationKind: "reasoning", status: "completed" }),
        work("turn_1", 22, 1_260, SUPPRESS),
        m1(23, 1_270, "Suppressed trailing note", SUPPRESS),
      ],
      20,
    ],
    ["waits on failed turn", failed, null],
    ["waits on interrupted turn", interrupted, null],
    ["waits on pending turn", pending, null],
    [
      "resolves after failed and interrupted turns once a turn completes",
      [...failed, ...interrupted, ...turn("turn_ok", 35, 1_300, 1_400, "Ready to ship BBP-185.")],
      35,
    ],
    [
      "resolves flat completed turn containing a failed tool call",
      [
        m1(10, 1_020, "Mid-turn note about BBP-185 before command"),
        errW(11, 1_040),
        m1(12, 1_080, READY),
        work("turn_2", 20, 5_000),
        msg("turn_2", 21, 5_050, ROUTINE),
      ],
      12,
    ],
    [
      "resolves collapsed completed turn containing a failed tool call",
      [
        tr1(10, 950, 1_100, { children: [errW(11, 1_030)] }),
        errW(12, 1_050),
        m1(14, 1_090, READY),
        ...turn2,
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
  ];
  test.each(cases)("%s", (_name, rows, expected) => expect(resolve(rows)).toBe(expected));

  test("marks MESSAGE_SEQ_NONE when the ask predates the timeline window and excludes failed turns", () => {
    const page = { olderCursor: { anchorId: "root:msg_899", anchorSeq: 899 } };
    expect(
      resolve(turn("turn_99", 911, 50_000, 50_100, "Weekly sweep: BBP-185 still open."), page),
    ).toBe(MESSAGE_SEQ_NONE);
    expect(extractCompletedTimelineTurns({ rows: failed })).toEqual([]);
  });
});

describe("ship-ask link persistence, coalescing, signal, and evict race", () => {
  test("PR path derives deterministic ChangeKey, falls back to task page before idle, persists seq once on idle, and never rescans", async () => {
    const s = await shipAskSession("BBP-10", {
      branch: "scott/bbp-185",
      provider: {
        readPullRequest: async () => SAMPLE_PR,
        findPullRequestForHead: async () => SAMPLE_PR,
      },
    });
    const home = s.host.server.store.captain(s.captainId)!.homeProjectId;
    expect(s.ask.messageSeq).toBeNull();

    const itemBefore = await s.firstAsk();
    expect(itemBefore).toMatchObject({ id: "a1", task: "BBP-10", captainProjectId: home });
    expect(itemBefore.messageSeq).toBeUndefined();
    const beforeIdle = await s.review();
    expect(s.links(itemBefore, beforeIdle.summary)).toEqual({
      sourceControl: changeLink(`gh:${REPO}:smsunarto:scott/bbp-185`, "PR #297"),
      review: taskLink("BBP-10"),
    });
    expect(s.timelineCalls()).toHaveLength(0);

    s.setRows([
      ...s.askTurn("turn_old", 5, -900, -500, "Earlier BBP-10 note"),
      ...s.askTurn("turn_present", 12, -100, 60, "Ready to ship BBP-10 (PR #297).", {
        children: [msg("turn_sub", 9, s.ask.askedAt + 10, "Subagent BBP-10")],
      }),
      sys("turn_present", 13, s.ask.askedAt + 55, "operation", {
        operationKind: "reasoning",
        status: "completed",
      }),
    ]);
    await s.idle("Ready to ship BBP-10 (PR #297).");
    s.expectSeq(12, 1);
    expect(s.timelineCalls()[0]?.includeNestedRows).toBe("false");
    expect(s.timelineCalls()[0]?.signal).toBeInstanceOf(AbortSignal);

    const itemAfter = await s.firstAsk();
    expect(itemAfter).toMatchObject({ messageSeq: 12, captainProjectId: home });
    expect(s.links(itemAfter, beforeIdle.summary).review).toEqual({
      kind: "message",
      projectId: home,
      threadId: s.captainId,
      seq: 12,
    });

    // Subsequent unrelated thread.idle NEVER rescans or overwrites seq 12.
    s.pushRows(...s.askTurn("turn_later", 22, 5_000, 5_200, "Later routine mentioning BBP-10"));
    await s.idle("Later routine mentioning BBP-10");
    s.expectSeq(12, 1);
  });

  test("Direct path compare link and unmatched first completed turn storing MESSAGE_SEQ_NONE without rescanning", async () => {
    const s = await shipAskSession("BBP-13", { direct: true });
    expect(s.links(await s.firstAsk(), (await s.review()).summary)).toEqual({
      sourceControl: extLink(
        `https://github.com/${REPO}/compare/main...${HEAD}`,
        `main...${HEAD.slice(0, 7)}`,
      ),
      review: taskLink("BBP-13"),
    });
    s.setRows(s.askTurn("turn_1", 12, -50, 50, "Ship ask is open in the banner."));
    await s.idle();
    s.expectSeq(MESSAGE_SEQ_NONE, 1);
    expect((await s.firstAsk()).messageSeq).toBeUndefined();

    s.pushRows(
      ...s.askTurn("turn_2", 32, 10_000, 10_100, "Routine: BBP-13 is still snoozed; moving on."),
    );
    await s.idle();
    s.expectSeq(MESSAGE_SEQ_NONE, 1);
  });

  test("coalesces concurrent thread.idle events", async () => {
    const s = await shipAskSession("BBP-14", { direct: true });
    s.setRows([
      turnRow("turn_err", 10, s.ask.askedAt + 10, s.ask.askedAt + 20, { status: "error" }),
    ]);
    const [gate, firstStarted] = [deferred(), deferred()];
    s.host.timelineHold.gate = gate.promise;
    s.host.timelineHold.onCall = () => {
      if (s.timelineCalls().length === 1) firstStarted.resolve();
      else if (s.timelineCalls().length === 2)
        s.setRows(s.askTurn("turn_ok", 22, 50, 80, "Ready to ship BBP-14."));
    };

    const idle1 = s.idle();
    await firstStarted.promise;
    const [idle2, idle3] = [s.idle(), s.idle()];
    expect(s.timelineCalls()).toHaveLength(1);

    s.host.timelineHold.gate = null;
    gate.resolve();
    await Promise.all([idle1, idle2, idle3]);
    s.expectSeq(22, 2);
  });

  test("a reload aborts the timeline read under way", async () => {
    const s = await shipAskSession("BBP-14", { direct: true });
    s.setRows([]);
    const started = deferred();
    s.host.timelineHold.gate = deferred().promise;
    s.host.timelineHold.onCall = () => started.resolve();
    s.idle().catch(() => undefined);
    await started.promise;
    const signal = s.timelineCalls()[0]?.signal;
    expect(signal?.aborted).toBe(false);
    await s.host.reload();
    expect(signal?.aborted).toBe(true);
  });

  test("evict bumps generation and drops inFlightReview so a stale in-flight shipReview cannot poison cache or override persisted seq", async () => {
    let checksCalls = 0;
    const [started, heldChecks] = [deferred(), deferred<typeof PASSED_CHECKS>()];
    const s = await shipAskSession("BBP-12", {
      direct: true,
      provider: {
        readChecks: async () =>
          ++checksCalls === 2 ? (started.resolve(), heldChecks.promise) : PASSED_CHECKS,
      },
    });
    const stale = s.review();
    await started.promise;
    s.setRows(s.askTurn("turn_present", 33, -50, 120, "Presenting BBP-12 for ship."));
    await s.idle("Presenting BBP-12 for ship.");
    expect(s.askSeq()).toBe(33);
    expect((await s.review()).summary?.checks.status).toBe("passed");
    expect(checksCalls).toBe(3);
    heldChecks.resolve({ ...PASSED_CHECKS, passed: 99, total: 99 });
    await stale;
    expect((await s.review()).summary?.checks.passed).toBe(2);
  });
});
