import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  isShipCaution,
  type ShipCheckItem,
  type ShipChecks,
  type ShipPullRequest,
  type ShipReviewResult,
  type ShipSummary,
} from "../contract/ship.ts";
import {
  briefRemoteSaysDirectShip,
  countReviewRounds,
  createShipDataProvider,
  EMPTY_CHECKS,
  isDirectShipRepo,
  isSafeRef,
  isSafeRepo,
  parseBriefTargetBranch,
  parseExactHeadPullRequest,
  parseRepoFromPrUrl,
  summarizeChecks,
  type ShipDataProvider,
  type ShipRepoInfo,
} from "./ship-data.ts";
import {
  captainSession,
  makeCompare as baseCompare,
  makeShipProvider,
  writeDrive,
  type CaptainHost,
} from "../../test/test-host.ts";

const DEFAULT_REPO = "smsunarto/bb-plugins";
const failWith = (msg: string) => async () => {
  throw new Error(msg);
};
const makePr = (
  number: number,
  headSha: string | null,
  { repo = DEFAULT_REPO, ...rest }: Partial<ShipPullRequest> & { repo?: string } = {},
): ShipPullRequest => ({
  number,
  title: `PR #${number}`,
  url: `https://github.com/${repo}/pull/${number}`,
  state: "open",
  baseBranch: "main",
  headSha,
  ...rest,
});
const attachPr = (
  host: CaptainHost,
  taskId: string,
  { url, number, title, state }: Pick<ShipPullRequest, "url" | "number" | "title" | "state">,
  threadIds: string[] = [],
) => host.tasks.pullRequests.set(taskId, [{ url, number, title, state, threadIds }]);
const makeChecks = (rows: readonly [string, ShipCheckItem["state"], string?][]): ShipChecks => {
  const items = rows.map(([name, state, url]) => ({ name, state, url: url ?? null }));
  const count = (s: ShipCheckItem["state"]) => items.filter((i) => i.state === s).length;
  const [passed, pending, failed] = [count("passed"), count("pending"), count("failed")];
  const status = failed > 0 ? "failed" : pending > 0 ? "pending" : passed > 0 ? "passed" : "none";
  return { status, passed, pending, failed, total: items.length, items };
};
const fileCompare = (
  head: string,
  path: string,
  extra: { mergeBase?: string; subject?: string; additions?: number; deletions?: number } = {},
) => {
  const [additions, deletions] = [extra.additions ?? 4, extra.deletions ?? 1];
  return baseCompare(head, {
    ...(extra.mergeBase && { mergeBase: extra.mergeBase }),
    commits: [{ sha: head, subject: extra.subject ?? `feat: commit ${head.slice(0, 7)}` }],
    files: [{ path, previousPath: null, status: "modified", additions, deletions, binary: false }],
    totalAdditions: additions,
    totalDeletions: deletions,
  });
};
type ProviderOverrides = Partial<ShipDataProvider> & { repoInfo?: ShipRepoInfo | Error };
const makeProvider = ({ repoInfo, ...rest }: ProviderOverrides = {}): ShipDataProvider =>
  makeShipProvider({
    ...(repoInfo !== undefined && {
      readRepoInfo: async () => {
        if (repoInfo instanceof Error) throw repoInfo;
        return repoInfo;
      },
    }),
    ...rest,
  });
const attachThread = (
  host: CaptainHost,
  taskId: string,
  id: string,
  label: string,
  o: Partial<Parameters<CaptainHost["addThread"]>[0]> & {
    role?: "implement" | "review";
    roleCaptainId?: string;
  } = {},
) => {
  const { role, roleCaptainId, ...thread } = o;
  host.addThread({ id, parentThreadId: null, ...thread });
  host.attach(taskId, id, label);
  if (role) {
    host.server.store.putCrewRole({
      threadId: id,
      captainId: roleCaptainId ?? thread.parentThreadId!,
      role,
      reportDueSince: null,
      contractSent: true,
      baseBranch: "main",
    });
  }
};
const attachImpl = (host: CaptainHost, cap: string, taskId: string, id: string, branch: string) =>
  attachThread(host, taskId, id, "Captain Implement · 1", {
    parentThreadId: cap,
    environmentBranchName: branch,
    role: "implement",
  });
const readShipReview = (host: CaptainHost, captainId: string, askId = "a1") =>
  host.callRpc("shipReview", { captainId, askId }) as Promise<ShipReviewResult>;
const openShipAsk = (
  host: CaptainHost,
  captainId: string,
  taskKey: string,
  head: string,
  shipData: Record<string, unknown> | null,
  overrides: Record<string, unknown> = {},
) =>
  host.server.store.openAsk({
    captainId,
    kind: "ship",
    taskKey,
    head,
    verdict: "passed",
    shipPath: "direct",
    shipData: shipData === null ? null : JSON.stringify(shipData),
    text: `Ship ${taskKey}`,
    detail: "Review passed.",
    options: ["Ship", "Hold"],
    askedAt: host.now(),
    ...overrides,
  });

async function shipSession(opts: {
  provider?: ProviderOverrides;
  repo?: string;
  repoFile?: string | null;
  taskKey: string;
  title?: string;
  description?: string;
  impl?: readonly [string, string];
  pr?: ShipPullRequest;
  attachPr?: boolean;
}) {
  const { pr, taskKey } = opts;
  const session = await captainSession({
    shipData: makeProvider({
      ...(pr && { readPullRequest: async (_r, n) => (n === pr.number ? pr : null) }),
      ...opts.provider,
    }),
  });
  const { host, captainId, as } = session;
  const repoFile =
    opts.repoFile === undefined ? `Repo: ${opts.repo ?? DEFAULT_REPO}\n` : opts.repoFile;
  if (repoFile !== null) writeDrive(host, captainId, "repos/BBPLUGINS.md", repoFile);
  const task = host.addTask(taskKey, {
    ...(opts.title !== undefined && { title: opts.title }),
    ...(opts.description !== undefined && { description: opts.description }),
  });
  if (opts.impl) attachImpl(host, captainId, task.id, opts.impl[0], opts.impl[1]);
  if (pr && opts.attachPr !== false) attachPr(host, task.id, pr);
  const ask = () => host.server.store.ask("a1");
  const shipVerdict = (head: string, ...extra: string[]) =>
    as(["verdict", taskKey, "review", "passed", "--head", head, "--ship", ...extra]);
  const expectShipOk = async (head: string, ...extra: string[]) => {
    const res = await shipVerdict(head, ...extra);
    expect(res.exitCode, res.stderr).toBe(0);
    return res;
  };
  const expectShipRefused = async (
    head: string,
    expectedIn: string | readonly string[],
    expectedOut: readonly string[] = [],
  ) => {
    const res = await shipVerdict(head);
    expect(res.exitCode, taskKey).toBe(1);
    for (const s of typeof expectedIn === "string" ? [expectedIn] : expectedIn)
      expect(res.stderr, taskKey).toContain(s);
    for (const s of expectedOut) expect(res.stderr, taskKey).not.toContain(s);
    expect(host.server.store.asksOf(captainId)).toHaveLength(0);
    expect(host.server.store.verdictsOf(host.tasks.tasks.map((t) => t.id)).size).toBe(0);
  };
  return {
    ...session,
    task,
    ask,
    snapshot: () => JSON.parse(ask()!.shipData!) as ShipSummary,
    expectShipOk,
    expectShipRefused,
    shipReview: (askId = "a1") => readShipReview(host, captainId, askId),
  };
}

describe("ship-data pure parsers & validators", () => {
  test("validates safe repos, refs, and HTTPS-only PR URLs", () => {
    expect(isSafeRepo(DEFAULT_REPO)).toBe(true);
    for (const r of ["-evil/repo", "owner/-repo", "owner/..repo"])
      expect(isSafeRepo(r), r).toBe(false);
    for (const r of ["main", "release/v2.1"]) expect(isSafeRef(r), r).toBe(true);
    for (const r of ["-main", "a/../b", "..", "main/"]) expect(isSafeRef(r), r).toBe(false);

    expect(parseRepoFromPrUrl(`https://github.com/${DEFAULT_REPO}/pull/285`)).toEqual({
      repo: DEFAULT_REPO,
      number: 285,
    });
    // Non-HTTPS or deep file links are rejected by review-request's parser.
    for (const u of [
      `http://github.com/${DEFAULT_REPO}/pull/285`,
      "https://github.com/org/repo/pull/12/files",
      "https://example.com/pull/12",
    ])
      expect(parseRepoFromPrUrl(u), u).toBeNull();
  });

  test("classifies direct-ship repos and canonical brief Remote: lines", () => {
    for (const [nameWithOwner, isFork, expected] of [
      [DEFAULT_REPO, false, true],
      ["SMSUNARTO/tools", false, true],
      ["smsunarto/bb", true, false],
      ["Argus-Labs/game-studio", false, true],
      ["argus-labs/game-studio", false, true],
      ["argus-labs/game-studio", true, false],
      ["get-bb/bb-plugins", false, false],
    ] as const)
      expect(isDirectShipRepo({ nameWithOwner, isFork }), nameWithOwner).toBe(expected);
    // Missing or non-boolean isFork is never eligible for direct ship.
    for (const v of [undefined, null, 0, "", "false"])
      expect(
        isDirectShipRepo({ nameWithOwner: "smsunarto/demo", isFork: v as unknown as boolean }),
      ).toBe(false);

    // H1 / L1: accept bare direct ship and captain-brief template tails; reject trailing negations & free-form text.
    for (const s of [
      "Target branch: main\nRemote: direct ship\n",
      "Remote: `direct ship`\n",
      "Remote: direct-ship.\n",
      "Remote: direct ship: push the branch; no PR.\n",
      "Remote: direct ship; no PR\n",
      "Remote: direct ship (bug fix).\n",
    ])
      expect(briefRemoteSaysDirectShip(s), s).toBe(true);
    for (const s of [
      "Remote: yes: direct ship to main\n",
      "Remote: direct ship not allowed\n",
      "Remote: direct-ship is forbidden here\n",
      "Remote: direct ship? no, open a PR\n",
      "Remote: direct ship: not allowed\n",
      "Remote: no direct ship\n",
      "Remote: not direct ship, open a PR\n",
      "Remote: never direct ship\n",
      "Remote: yes: open a PR\n",
      "This repo uses direct ship.\nRemote: push branch\n",
      "```md\nRemote: direct ship\n```\n",
    ])
      expect(briefRemoteSaysDirectShip(s), s).toBe(false);

    expect(parseBriefTargetBranch("Target branch: main. Review diffs against it.")).toBe("main");
    expect(parseBriefTargetBranch("Target branch: `release/v2`\n")).toBe("release/v2");
  });

  test("counts review rounds from Review threads' Final comments or Captain Verdict comments", () => {
    const reviewThreads = new Set(["thr_rev"]);
    const msg = (body: string, threadId: string) => ({ body, kind: "agent", threadId });
    const comments = [
      msg("Final: implemented feature", "thr_impl"),
      msg("Final: 3 findings", "thr_rev"),
      msg("Final: 0 findings", "thr_rev"),
    ];
    expect(countReviewRounds("passed", reviewThreads, comments)).toBe(2);
    expect(countReviewRounds("skipped", reviewThreads, comments)).toBe(0);
    expect(
      countReviewRounds("passed", new Set(), [
        msg("Verdict: review findings at aaa. Fix bug.", "thr_cap"),
        msg("Verdict: review passed at bbb. Looks good.", "thr_cap"),
      ]),
    ).toBe(2);
    expect(countReviewRounds("passed", new Set(), [])).toBeNull();
  });

  test("summarizes CI check runs and commit statuses and drops non-HTTPS URLs", () => {
    expect(summarizeChecks([], [])).toEqual(EMPTY_CHECKS);
    const run = (name: string, conclusion: string | null, html_url?: string) => ({
      name,
      status: conclusion === null ? "in_progress" : "completed",
      conclusion,
      ...(html_url !== undefined && { html_url }),
    });
    const passed = summarizeChecks(
      [run("Lint", "success", "https://gh/1"), run("Test", "success", "http://insecure/2")],
      [{ context: "React Doctor", state: "success", target_url: "https://gh/3" }],
    );
    expect(passed).toMatchObject({ status: "passed", passed: 3, pending: 0, failed: 0, total: 3 });
    expect(passed.items[1]?.url).toBeNull();
    for (const [conclusion, expected] of [
      ["success", { status: "pending", passed: 1, pending: 1, failed: 0, total: 2 }],
      ["failure", { status: "failed", passed: 0, pending: 1, failed: 1, total: 2 }],
    ] as const)
      expect(summarizeChecks([run("Lint", conclusion), run("Test", null)], [])).toMatchObject(
        expected,
      );
  });

  test("parseExactHeadPullRequest matches only exact headRefOid and never falls back to list[0]", () => {
    const head = "a".repeat(40);
    const rawPr = (number: number, headRefOid: string, title: string) => ({
      number,
      title,
      url: `https://github.com/${DEFAULT_REPO}/pull/${number}`,
      state: "OPEN",
      isDraft: false,
      baseRefName: "main",
      headRefOid,
    });
    const unrelated = rawPr(10, "b".repeat(40), "Unrelated PR");
    expect(parseExactHeadPullRequest(JSON.stringify([unrelated]), head)).toBeNull();
    expect(
      parseExactHeadPullRequest(
        JSON.stringify([unrelated, rawPr(11, head.toUpperCase(), "Exact match")]),
        head,
      )?.number,
    ).toBe(11);
  });

  test("readRepoInfo validates gh JSON output and rejects missing or non-boolean isFork", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "captain-gh-test-"));
    const origPath = process.env["PATH"] ?? "";
    const provider = createShipDataProvider();
    const readWith = (extra = "") => {
      const ghPath = join(binDir, "gh");
      const payload = `{"nameWithOwner":"smsunarto/demo",${extra}"defaultBranchRef":{"name":"main"}}`;
      writeFileSync(ghPath, `#!/bin/sh\nprintf '%s\\n' '${payload}'\n`);
      chmodSync(ghPath, 0o755);
      return provider.readRepoInfo("smsunarto/demo", AbortSignal.timeout(5_000));
    };
    try {
      process.env["PATH"] = `${binDir}${delimiter}${origPath}`;
      for (const extra of ["", '"isFork":"false",'])
        await expect(readWith(extra)).rejects.toThrow();
      await expect(readWith('"isFork":false,')).resolves.toEqual({
        nameWithOwner: "smsunarto/demo",
        isFork: false,
        parent: null,
        defaultBranch: "main",
      });
    } finally {
      process.env["PATH"] = origPath;
      rmSync(binDir, { recursive: true, force: true });
    }
  });
});

describe("snapshot-only shipReview", () => {
  test("captures snapshot once and review() never re-fetches compare", async () => {
    const [head1, head2, mergeBase] = ["1".repeat(40), "2".repeat(40), "9".repeat(40)];
    let livePrHead = head1;
    let checksFail = false;
    let liveChecks = makeChecks([
      ["Lint", "passed", `https://github.com/${DEFAULT_REPO}/runs/1`],
      ["Test", "passed", `https://github.com/${DEFAULT_REPO}/runs/2`],
    ]);
    const compareCalls: { repo: string; baseRef: string; head: string }[] = [];
    const draftPr = (headSha: string, number = 285) =>
      makePr(number, headSha, { title: "feat(captain): show ship diff", state: "draft" });

    const { host, captainId, task, expectShipOk, shipReview } = await shipSession({
      provider: {
        readPullRequest: async (_repo, number) => draftPr(livePrHead, number),
        async readCompare(repo, baseRef, head) {
          compareCalls.push({ repo, baseRef, head });
          expect(head).toBe(head1);
          return fileCompare(head1, "plugins/captain/src/a.ts", {
            mergeBase,
            subject: "feat(captain): reviewed commit",
            additions: 10,
            deletions: 2,
          });
        },
        async readChecks(_repo, head) {
          expect(head).toBe(head1);
          if (checksFail) throw new Error("GitHub 503");
          return liveChecks;
        },
      },
      taskKey: "BBPLUGINS-1",
      title: "Ship ask review",
    });
    attachThread(host, task.id, "thr_impl", "Captain Implement · 1", { parentThreadId: captainId });
    attachThread(host, task.id, "thr_rev", "Captain Review · 1", { parentThreadId: captainId });
    host.report("BBPLUGINS-1", "thr_rev", "Final: 2 findings");
    host.report("BBPLUGINS-1", "thr_rev", "Final: 0 findings");
    attachPr(host, task.id, draftPr(head1), ["thr_impl"]);

    await expectShipOk(head1);
    // Capture ran readCompare once.
    expect(compareCalls).toEqual([{ repo: DEFAULT_REPO, baseRef: "main", head: head1 }]);

    // `asks` returns a slim preview (counts only, no commits/files arrays).
    const asks = (await host.callRpc("asks", { captainId })) as {
      items: { ship?: Record<string, unknown> }[];
    };
    expect(asks.items[0]?.ship).toMatchObject({
      path: "pr",
      head: head1,
      commitCount: 1,
      fileCount: 1,
      reviewRounds: 2,
      taskTitle: "Ship ask review",
    });
    expect(asks.items[0]?.ship).not.toHaveProperty("commits");
    expect(asks.items[0]?.ship).not.toHaveProperty("files");

    // Even if PR moves to head2 and task's Drive/PR state mutates, review() never re-runs compare!
    livePrHead = head2;
    liveChecks = makeChecks([
      ["Lint", "passed"],
      ["Test", "failed"],
    ]);
    host.tasks.pullRequests.set(task.id, []);
    writeDrive(host, captainId, "repos/BBPLUGINS.md", "Repo: other/repo\n");

    const review = await shipReview();
    expect(compareCalls).toHaveLength(1);
    expect(review.summary).toMatchObject({
      head: head1,
      mergeBase,
      repo: DEFAULT_REPO,
      headMoved: { currentHead: head2, source: "pr" },
      checksStale: false,
      checks: { status: "failed" },
    });
    expect(review.summary!.files.map((f) => f.path)).toEqual(["plugins/captain/src/a.ts"]);

    // M2: When live checks error after TTL expires, keep the last live result ("failed") labeled stale
    // instead of reverting to capture-time "passed", and isShipCaution treats checksStale as caution.
    checksFail = true;
    host.setNow(host.now() + 20_000);
    expect((await shipReview()).summary).toMatchObject({
      checks: { status: "failed" },
      checksStale: true,
      checksCapturedAt: expect.any(Number),
    });
    expect(
      isShipCaution({
        checks: makeChecks([
          ["Lint", "passed"],
          ["Test", "passed"],
        ]),
        checksStale: true,
        headMoved: null,
        unavailableReason: null,
      }),
    ).toBe(true);
  });

  test("direct-path reads crew branch from real SDK threads.list environmentBranchName and detects headMoved", async () => {
    const [recordedHead, movedHead] = ["a".repeat(40), "b".repeat(40)];
    let remoteBranchHead: string | null = recordedHead;
    const { expectShipOk, expectShipRefused, shipReview } = await shipSession({
      provider: {
        readCompare: async (_repo, _base, head) => fileCompare(head, "reviewed.ts"),
        readBranchHead: async (_repo, branch) => (
          expect(branch).toBe("crew/bbp-158"),
          remoteBranchHead
        ),
      },
      taskKey: "BBPLUGINS-2",
      title: "Direct ship test",
      description: "Target branch: main\nRemote: direct ship\n",
      // Real SDK shape: `environmentBranchName` on threads.list (no made-up `environment.cwd`).
      impl: ["thr_impl_direct", "crew/bbp-158"],
    });

    // If crew branch is NOT pushed yet, verdict --ship refuses with crew-branch-missing!
    remoteBranchHead = null;
    await expectShipRefused(recordedHead, "crew-branch-missing");

    // Once pushed, verdict --ship succeeds and records `crewBranch` in snapshot.
    remoteBranchHead = recordedHead;
    await expectShipOk(recordedHead);

    // Crew branch advances past recordedHead -> shipReview reports headMoved while keeping recordedHead files.
    remoteBranchHead = movedHead;
    const review = await shipReview();
    expect(review.summary).toMatchObject({
      path: "direct",
      pr: null,
      crewBranch: "crew/bbp-158",
      head: recordedHead,
      headMoved: { currentHead: movedHead, source: "branch" },
    });
    expect(review.summary!.files.map((f) => f.path)).toEqual(["reviewed.ts"]);
  });

  test("shipReview distinguishes liveHead matched, unknown (failed or missing headSha), and moved", async () => {
    const [head1, head2] = ["1".repeat(40), "2".repeat(40)];
    let prMode: "matched" | "throw" | "null" | "no-sha" | "moved" = "matched";
    const { host, expectShipOk, shipReview } = await shipSession({
      pr: makePr(285, head1, { title: "Live head state test" }),
      provider: {
        readPullRequest: async () => {
          if (prMode === "throw") throw new Error("gh api timeout");
          if (prMode === "null") return null;
          return makePr(285, prMode === "no-sha" ? null : prMode === "moved" ? head2 : head1, {
            title: "Live head state test",
          });
        },
        readCompare: async () => fileCompare(head1, "plugins/captain/src/a.ts"),
      },
      taskKey: "BBPLUGINS-3",
      title: "Live head state test",
      description: "Target branch: main\nRemote: yes\n",
    });
    await expectShipOk(head1);

    for (const [mode, liveHead, headMoved] of [
      ["matched", "matched", null],
      ["throw", "unknown", null],
      ["null", "unknown", null],
      ["no-sha", "unknown", null],
      ["moved", "moved", { currentHead: head2, source: "pr" }],
    ] as const) {
      prMode = mode;
      host.setNow(host.now() + 20_000);
      const res = await shipReview();
      expect(res.liveHead, mode).toBe(liveHead);
      expect(res.summary?.headMoved, mode).toEqual(headMoved);
    }
  });

  test("review result cache eviction stays independent of retained check history after TTL expiry", async () => {
    const passing = makeChecks([["Test", "passed"]]);
    const failing = makeChecks([["Test", "failed"]]);
    let [readChecksCalls, offline, firstAskFails] = [0, false, false];
    const headOf = (index: number) => index.toString(16).padStart(40, "0");

    const { host, captainId } = await captainSession({
      shipData: makeProvider({
        readBranchHead: async (_repo, branch) => headOf(Number(branch.replace("crew/t", ""))),
        readChecks: async (_repo, head) => {
          readChecksCalls += 1;
          if (offline) throw new Error("GitHub offline");
          return firstAskFails && head === headOf(1) ? failing : passing;
        },
      }),
    });
    const askIds = Array.from({ length: 65 }, (_, idx) => {
      const i = idx + 1;
      const head = headOf(i);
      return openShipAsk(host, captainId, `BBPLUGINS-${i}`, head, {
        ...baseCompare(head, { commits: [{ sha: head, subject: `feat: task ${i}` }] }),
        path: "direct",
        head,
        targetBranch: "main",
        repo: DEFAULT_REPO,
        crewBranch: `crew/t${i}`,
        pr: null,
        verdict: "passed",
        reviewRounds: 1,
        note: null,
        checks: passing,
        checksCapturedAt: host.now(),
        checksStale: false,
        headMoved: null,
        unavailableReason: null,
        diffAvailable: true,
      }).id;
    });
    const read = (idx: number) => readShipReview(host, captainId, askIds[idx]!);

    // Prime 64 asks with passing checks.
    for (let i = 0; i < 64; i += 1) await read(i);
    expect(readChecksCalls).toBe(64);

    // Expire the 20s cache window, refresh the first ask with failed CI, then read the 65th ask.
    host.setNow(host.now() + 21_000);
    firstAskFails = true;
    expect((await read(0)).summary!.checks.status).toBe("failed");
    expect(readChecksCalls).toBe(65);
    await read(64);
    expect(readChecksCalls).toBe(66);

    // Disconnect provider and revisit the first ask immediately: must hit fresh cache (no 67th read).
    offline = true;
    expect((await read(0)).summary).toMatchObject({
      checks: { status: "failed" },
      checksStale: false,
    });
    expect(readChecksCalls).toBe(66);

    // Even after TTL expires while offline, retained check history keeps the failed status (never older passing snapshot).
    host.setNow(host.now() + 21_000);
    expect((await read(0)).summary).toMatchObject({
      checks: { status: "failed" },
      checksStale: true,
    });
  });
});

describe("fail-closed verdict --ship classification", () => {
  test("classifies PR path and direct path (smsunarto/* and Argus-Labs/game-studio) ignoring --reason", async () => {
    const head = "a".repeat(40);
    const expectPrPath = async (
      repo: string,
      pr: ShipPullRequest,
      taskKey: string,
      extra: string[] = [],
    ) => {
      const { ask, expectShipOk } = await shipSession({
        repo,
        pr,
        taskKey,
        description: "Target branch: main\nRemote: direct ship\n",
      });
      await expectShipOk(head, ...extra);
      expect(ask()).toMatchObject({ shipPath: "pr", options: ["Ship", "Hold"] });
      expect(ask()?.detail).toContain(`Ships PR #${pr.number} into main.`);
    };

    await expectPrPath(
      "get-bb/bb-plugins",
      makePr(285, head, { repo: "get-bb/bb-plugins", title: "Show work to review" }),
      "BBPLUGINS-10",
      ["--reason", "Direct ship to main."],
    );
    for (const repo of [DEFAULT_REPO, "Argus-Labs/game-studio"]) {
      const { ask, snapshot, expectShipOk } = await shipSession({
        repo,
        provider: { readBranchHead: async () => head },
        taskKey: "BBPLUGINS-11",
        description: "Target branch: main\nRemote: direct ship: push the branch; no PR.\n",
        impl: ["thr_impl_direct_ok", "crew/direct-ok"],
      });
      await expectShipOk(head, "--reason", "Ships PR #999 into main.");
      expect(ask(), repo).toMatchObject({ shipPath: "direct", options: ["Ship", "Hold"] });
      expect(ask()?.detail, repo).toContain("Ships directly to main, no PR.");
      // M3: free-text --reason must never surface as summary.note on the ship banner.
      expect(snapshot().note, repo).toBeNull();
    }
    // L6: direct-ship repo WITH an open PR classifies as PR (not direct).
    await expectPrPath(
      DEFAULT_REPO,
      makePr(301, head, { title: "Open PR on personal repo" }),
      "BBPLUGINS-12",
    );
  });

  test("L4: reviewRounds includes the current verdict --ship call when counting from verdict comments", async () => {
    const head = "d".repeat(40);
    const { as, snapshot, expectShipOk } = await shipSession({
      provider: { readBranchHead: async () => head },
      taskKey: "BBPLUGINS-15",
      description: "Target branch: main\nRemote: direct ship\n",
      impl: ["thr_impl_r2", "crew/r2"],
    });
    expect(
      (await as(["verdict", "BBPLUGINS-15", "review", "findings", "--reason", "fix edge case"]))
        .exitCode,
    ).toBe(0);
    await expectShipOk(head, "--reason", "clean");
    expect(snapshot().reviewRounds).toBe(2);
  });

  test("a ship ask without stored ship_data reports unavailable without mutating the store", async () => {
    const head = "f".repeat(40);
    const { host, captainId } = await captainSession({ shipData: makeProvider() });
    const ask = openShipAsk(host, captainId, "BBPLUGINS-50", head, null, {
      shipPath: null,
      text: "Merge BBPLUGINS-50: Missing snapshot",
      detail: `Review passed at ${head}.`,
      options: ["Merge", "Hold"],
    });
    const review = await readShipReview(host, captainId, ask.id);
    expect(review.summary).toBeNull();
    expect(review.unavailableReason).toBeTruthy();
  });

  test("fork owned by smsunarto ships by PR to parent and refuses without an open PR", async () => {
    const head = "c".repeat(40);
    const pr = makePr(77, head, { repo: "get-bb/bb", title: "Upstream fix" });
    const { host, task, ask, expectShipOk, expectShipRefused } = await shipSession({
      repo: "smsunarto/bb",
      pr,
      attachPr: false,
      provider: {
        repoInfo: {
          nameWithOwner: "smsunarto/bb",
          isFork: true,
          parent: "get-bb/bb",
          defaultBranch: "main",
        },
      },
      taskKey: "BBPLUGINS-12",
      description: "Target branch: main\nRemote: direct ship\n",
    });
    await expectShipRefused(head, "is a fork (ships by PR to get-bb/bb)");
    attachPr(host, task.id, pr);
    await expectShipOk(head);
    expect(ask()).toMatchObject({ shipPath: "pr" });
  });

  describe("pull request lookups Tasks could not read", () => {
    const UNREAD_HEAD = "f".repeat(40);
    const UNREAD_PR = makePr(310, UNREAD_HEAD, { title: "Implement PR" });
    type UnreadSetup = (h: CaptainHost, c: string, t: string) => string[];
    const rev =
      (id: string, archived: boolean, extra: string[] = []): UnreadSetup =>
      (h, c, t) => (
        attachThread(h, t, id, "Captain Review · 1", {
          parentThreadId: c,
          archivedAt: archived ? 4_000 : null,
          role: "review",
        }),
        [id, ...extra]
      );
    const free =
      (id: string, o?: { deletedAt?: number; withPr?: boolean; fault?: Error }): UnreadSetup =>
      (h, _c, t) => {
        attachThread(h, t, id, "Freeform", o?.deletedAt ? { deletedAt: o.deletedAt } : {});
        if (o?.withPr) attachPr(h, t, UNREAD_PR, ["thr_impl"]);
        if (o?.fault) h.threadFaults.get = o.fault;
        return [id];
      };
    /** A task with its Implement thread's PR #310 attached, on a repo that ships by PR. */
    const prTask = (num: string, provider: Partial<ShipDataProvider> = {}) =>
      shipSession({
        pr: UNREAD_PR,
        attachPr: false,
        provider,
        taskKey: `BBPLUGINS-${num}`,
        description: "Target branch: main\nRemote: yes\n",
        impl: ["thr_impl", "crew/impl"],
      });

    test.each<readonly [string, string, boolean, UnreadSetup]>([
      ["archived Review thread", "60", true, rev("thr_old_review", true)],
      ["live Review thread", "61", true, rev("thr_live_review", false)],
      [
        "archived + deleted with head fallback",
        "62",
        false,
        rev("thr_old_review", true, ["thr_deleted"]),
      ],
      [
        "released Review by role or attachment",
        "65",
        true,
        (h, _c, t) => {
          attachThread(h, t, "thr_rev", "Freeform", {
            role: "review",
            roleCaptainId: "thr_old_captain",
          });
          attachThread(h, t, "thr_rev_attached", "Captain Review · 2");
          return ["thr_rev", "thr_rev_attached"];
        },
      ],
      ["soft-deleted thread bb still returns", "66", true, free("thr_gone", { deletedAt: 4_000 })],
    ])("ignores unread %s and ships PR #310", async (_name, num, shouldAttachPr, setup) => {
      const { host, captainId, task, ask, expectShipOk } = await prTask(
        num,
        shouldAttachPr ? {} : { findPullRequestForHead: async () => UNREAD_PR },
      );
      if (shouldAttachPr) attachPr(host, task.id, UNREAD_PR, ["thr_impl"]);
      host.tasks.unavailablePullRequestThreads.set(task.id, setup(host, captainId, task.id));
      expect((await expectShipOk(UNREAD_HEAD)).stderr).toBe("");
      expect(ask()).toMatchObject({ shipPath: "pr" });
      expect(ask()?.detail).toContain("Ships PR #310 into main.");
    });

    test.each<readonly [string, string, UnreadSetup, readonly string[], readonly string[]]>([
      [
        "Implement thread",
        "63",
        rev("thr_old_review", true, ["thr_impl"]),
        [
          "pull request lookup unavailable for thr_impl, BBPLUGINS-63's Implement thread",
          "wake thr_impl's host so Tasks can read its PR",
          "bb tasks detach BBPLUGINS-63 --thread thr_impl",
        ],
        ["thr_old_review", "retry"],
      ],
      [
        "thread bb cannot read",
        "67",
        free("thr_unread", {
          withPr: true,
          fault: Object.assign(new Error("bb answered 500"), { status: 500 }),
        }),
        [
          "pull request lookup unavailable for thr_unread, and bb could not read the thread (bb answered 500)",
          "bb could not read thr_unread; if it can't own the change, detach it: bb tasks detach BBPLUGINS-67 --thread thr_unread",
        ],
        ["wake"],
      ],
      [
        "live thread outside crew",
        "64",
        free("thr_outsider", { withPr: true }),
        [
          "pull request lookup unavailable for thr_outsider, a live thread outside the crew on BBPLUGINS-64",
        ],
        [],
      ],
    ])(
      "refuses unread %s without mutating state",
      async (_name, num, setup, expectIn, expectOut) => {
        const { host, captainId, task, expectShipRefused } = await prTask(num);
        host.tasks.unavailablePullRequestThreads.set(task.id, setup(host, captainId, task.id));
        await expectShipRefused(UNREAD_HEAD, expectIn, expectOut);
      },
    );
  });

  describe("fails closed on every error path without mutating Tasks or opening an ask", () => {
    const FAIL_HEAD = "e".repeat(40);
    const FAIL_BRANCH: ProviderOverrides = { readBranchHead: async () => FAIL_HEAD };
    const NEGATED_REMOTE_ERR = 'brief Remote: line does not affirm "direct ship"';
    type FailOpts = {
      repoFile?: string | null;
      description?: string;
      provider?: ProviderOverrides;
      impl?: readonly [string, string];
      setup?: (host: CaptainHost, taskId: string) => void;
    };
    test.each<readonly [string, string, string, FailOpts]>([
      [
        "1. listTaskPullRequests throws",
        "30",
        "could not read pull requests",
        { setup: (h) => void h.tasks.failing.add("listTaskPullRequests") },
      ],
      [
        "2. unavailableThreadIds names thread",
        "31",
        "pull request lookup unavailable for thr_asleep01",
        {
          impl: ["thr_asleep01", "crew/asleep"],
          setup: (h, t) => void h.tasks.unavailablePullRequestThreads.set(t, ["thr_asleep01"]),
        },
      ],
      [
        "3. findPullRequestForHead throws",
        "32",
        "gh pr list on smsunarto/bb-plugins failed",
        { provider: { findPullRequestForHead: failWith("gh rate limited") } },
      ],
      [
        "4. attached PR wrong repo",
        "33",
        "belongs to other/repo, not smsunarto/bb-plugins",
        {
          setup: (h, t) =>
            void attachPr(h, t, makePr(5, null, { repo: "other/repo", title: "Wrong repo" })),
        },
      ],
      [
        "5. gh pr view fails on attached PR",
        "34",
        "gh pr view #12 on smsunarto/bb-plugins failed",
        {
          description: "",
          provider: { readPullRequest: failWith("gh pr view 500") },
          setup: (h, t) => void attachPr(h, t, makePr(12, null, { title: "Unverified" })),
        },
      ],
      [
        "6. readCompare snapshot fails",
        "35",
        "cannot capture ship snapshot",
        {
          impl: ["thr_impl_cmp_fail", "crew/cmp-fail"],
          provider: { ...FAIL_BRANCH, readCompare: failWith("404 commit not found on remote") },
        },
      ],
      [
        "7a. M1 crewSnapshot fails",
        "351",
        "could not read crew threads",
        {
          impl: ["thr_impl_m1", "crew/x"],
          provider: FAIL_BRANCH,
          setup: (h) => void h.tasks.failing.add("crewSnapshot"),
        },
      ],
      [
        "7b. M1 no Implement crew branch",
        "352",
        "has no Implement crew branch",
        { provider: FAIL_BRANCH },
      ],
      ...(
        [
          ["8a", "36", "no direct ship"],
          ["8b", "361", "direct ship not allowed"],
          ["8c", "362", "direct ship? no, open a PR"],
        ] as const
      ).map(([tag, num, text]): [string, string, string, FailOpts] => [
        `${tag}. BBPLUGINS-${num} negated Remote`,
        num,
        NEGATED_REMOTE_ERR,
        { description: `Remote: ${text}\n` },
      ]),
      [
        "9a. BBPLUGINS-37 missing Repo",
        "37",
        "has no Repo: <owner>/<repo> line",
        { repoFile: null },
      ],
      [
        "9b. BBPLUGINS-38 multiple Repo",
        "38",
        "has 2 Repo: lines",
        { repoFile: "Repo: smsunarto/a\nRepo: smsunarto/b\n" },
      ],
      [
        "9c. BBPLUGINS-39 gh repo view fail",
        "39",
        "gh repo view",
        { provider: { repoInfo: new Error("gh auth failed") } },
      ],
    ])("%s", async (_name, num, expectedErr, opts) => {
      const { host, task, expectShipRefused } = await shipSession({
        taskKey: `BBPLUGINS-${num}`,
        repoFile: opts.repoFile,
        description: opts.description ?? "Remote: direct ship\n",
        provider: opts.provider,
        impl: opts.impl,
      });
      opts.setup?.(host, task.id);
      await expectShipRefused(FAIL_HEAD, expectedErr);
    });
  });
});
