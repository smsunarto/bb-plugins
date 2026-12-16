// These downstream tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: async () => ({ classified: undefined, commit: async () => {} }),
}));
import { readFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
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
  DIRECT_SHIP_OWNERS,
  DIRECT_SHIP_REPOS,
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
  attachPr as attachTaskPr,
  captainSession,
  expectCliOk,
  expectCliRefused,
  makeCompare as baseCompare,
  makeShipProvider,
  makeShipSummary,
  openStoredAsk,
  seedCrewRole,
  writeDrive,
  type CaptainHost,
} from "../../test/test-host.ts";

const REPO = "smsunarto/bb-plugins";
const DIRECT = "Target branch: main\nRemote: direct ship\n";
const PR_DESC = "Target branch: main\nRemote: yes\n";
const failWith = (msg: string) => async () => {
  throw new Error(msg);
};
const makePr = (
  number: number,
  headSha: string | null,
  { repo = REPO, ...rest }: Partial<ShipPullRequest> & { repo?: string } = {},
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
  h: CaptainHost,
  tid: string,
  { url, number, title, state }: ShipPullRequest,
  threadIds: string[] = [],
) => attachTaskPr(h, tid, { url, number, title, state, threadIds });
const makeChecks = (rows: readonly [string, ShipCheckItem["state"], string?][]): ShipChecks => {
  const items = rows.map(([name, state, url]) => ({ name, state, url: url ?? null }));
  const n = (s: ShipCheckItem["state"]) => items.filter((i) => i.state === s).length;
  const [passed, pending, failed] = [n("passed"), n("pending"), n("failed")];
  const status = failed ? "failed" : pending ? "pending" : passed ? "passed" : "none";
  return { status, passed, pending, failed, total: items.length, items };
};
const fileCompare = (
  head: string,
  path: string,
  ex: { mergeBase?: string; subject?: string; additions?: number; deletions?: number } = {},
) => {
  const [additions, deletions] = [ex.additions ?? 4, ex.deletions ?? 1];
  return baseCompare(head, {
    ...(ex.mergeBase && { mergeBase: ex.mergeBase }),
    commits: [{ sha: head, subject: ex.subject ?? `feat: commit ${head.slice(0, 7)}` }],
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
  h: CaptainHost,
  tid: string,
  id: string,
  label: string,
  {
    role,
    roleCaptainId,
    ...thread
  }: Partial<Parameters<CaptainHost["addThread"]>[0]> & {
    role?: "implement" | "review";
    roleCaptainId?: string;
  } = {},
) => {
  h.addThread({ id, parentThreadId: null, ...thread });
  h.attach(tid, id, label);
  if (role)
    seedCrewRole(h.server.store, roleCaptainId ?? thread.parentThreadId!, {
      threadId: id,
      role,
      rung: null,
      baseBranch: "main",
    });
};
const attachImpl = (h: CaptainHost, cap: string, tid: string, id: string, branch: string) =>
  attachThread(h, tid, id, "Captain Implement · 1", {
    parentThreadId: cap,
    environmentBranchName: branch,
    role: "implement",
  });
const readShipReview = (h: CaptainHost, captainId: string, askId = "a1") =>
  h.callRpc("shipReview", { captainId, askId }) as Promise<ShipReviewResult>;

type ShipOpts = {
  provider?: ProviderOverrides;
  repo?: string;
  repoFile?: string | null;
  title?: string;
  description?: string;
  impl?: readonly [string, string];
  pr?: ShipPullRequest;
  attachPr?: boolean;
};
async function shipSession(num: string, opts: ShipOpts = {}) {
  const { pr } = opts;
  const taskKey = `BBPLUGINS-${num}`;
  const session = await captainSession({
    shipData: makeProvider({
      ...(pr && { readPullRequest: async (_r, n) => (n === pr.number ? pr : null) }),
      ...opts.provider,
    }),
  });
  const { host, captainId, as } = session;
  const repoFile = opts.repoFile === undefined ? `Repo: ${opts.repo ?? REPO}\n` : opts.repoFile;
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
  const expectShipOk = async (head: string, ...extra: string[]) =>
    expectCliOk(await shipVerdict(head, ...extra));
  const expectShipRefused = async (
    head: string,
    expectedIn: string | readonly string[],
    expectedOut: readonly string[] = [],
  ) => {
    const res = expectCliRefused(
      await shipVerdict(head),
      ...(typeof expectedIn === "string" ? [expectedIn] : expectedIn),
    );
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
    expect(isSafeRepo(REPO)).toBe(true);
    for (const r of ["-evil/repo", "owner/-repo", "owner/..repo"])
      expect(isSafeRepo(r)).toBe(false);
    for (const r of ["main", "release/v2.1"]) expect(isSafeRef(r), r).toBe(true);
    for (const r of ["-main", "a/../b", "..", "main/"]) expect(isSafeRef(r), r).toBe(false);
    expect(parseRepoFromPrUrl(`https://github.com/${REPO}/pull/285`)).toEqual({
      repo: REPO,
      number: 285,
    });
    // Non-HTTPS or deep file links are rejected by review-request's parser.
    for (const u of [
      `http://github.com/${REPO}/pull/285`,
      "https://github.com/org/repo/pull/12/files",
      "https://example.com/pull/12",
    ])
      expect(parseRepoFromPrUrl(u), u).toBeNull();
  });

  test("classifies direct-ship repos and canonical brief Remote: lines", () => {
    for (const [nameWithOwner, isFork, want] of [
      [REPO, false, true],
      ["SMSUNARTO/tools", false, true],
      ["smsunarto/bb", true, false],
      ["Argus-Labs/game-studio", false, true],
      ["argus-labs/game-studio", false, true],
      ["argus-labs/game-studio", true, false],
      ["get-bb/bb-plugins", false, false],
    ] as const)
      expect(isDirectShipRepo({ nameWithOwner, isFork }), nameWithOwner).toBe(want);
    // Missing or non-boolean isFork is never eligible for direct ship.
    for (const v of [undefined, null, 0, "", "false"])
      expect(isDirectShipRepo({ nameWithOwner: "smsunarto/demo", isFork: v as never })).toBe(false);

    // H1 / L1: accept bare direct ship and captain-brief template tails; reject trailing negations & free-form text.
    const rem = (line: string) => `Remote: ${line}\n`;
    const yes = [
      DIRECT,
      ...[
        "`direct ship`",
        "direct-ship.",
        "direct ship: push the branch; no PR.",
        "direct ship; no PR",
        "direct ship (bug fix).",
      ].map(rem),
    ];
    for (const s of yes) expect(briefRemoteSaysDirectShip(s), s).toBe(true);
    const no = [
      ...[
        "yes: direct ship to main",
        "direct ship not allowed",
        "direct-ship is forbidden here",
        "direct ship? no, open a PR",
        "direct ship: not allowed",
        "no direct ship",
        "not direct ship, open a PR",
        "never direct ship",
        "yes: open a PR",
      ].map(rem),
      "This repo uses direct ship.\nRemote: push branch\n",
      "```md\nRemote: direct ship\n```\n",
    ];
    for (const s of no) expect(briefRemoteSaysDirectShip(s), s).toBe(false);
    expect(parseBriefTargetBranch("Target branch: main. Review diffs against it.")).toBe("main");
    expect(parseBriefTargetBranch("Target branch: `release/v2`\n")).toBe("release/v2");
  });

  test("counts review rounds from Review threads' Final comments or Captain Verdict comments", () => {
    const rev = new Set(["thr_rev"]);
    const msg = (body: string, threadId: string) => ({ body, kind: "agent", threadId });
    const comments = [
      msg("Final: implemented feature", "thr_impl"),
      msg("Final: 3 findings", "thr_rev"),
      msg("Final: 0 findings", "thr_rev"),
    ];
    expect(countReviewRounds("passed", rev, comments)).toBe(2);
    expect(countReviewRounds("skipped", rev, comments)).toBe(0);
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
    for (const [c, want] of [
      ["success", { status: "pending", passed: 1, pending: 1, failed: 0, total: 2 }],
      ["failure", { status: "failed", passed: 0, pending: 1, failed: 1, total: 2 }],
    ] as const)
      expect(summarizeChecks([run("Lint", c), run("Test", null)], [])).toMatchObject(want);
  });

  test("parseExactHeadPullRequest matches only exact headRefOid and never falls back to list[0]", () => {
    const head = "a".repeat(40);
    const rawPr = (number: number, headRefOid: string, title: string) => ({
      number,
      title,
      url: `https://github.com/${REPO}/pull/${number}`,
      state: "OPEN",
      isDraft: false,
      baseRefName: "main",
      headRefOid,
    });
    const other = rawPr(10, "b".repeat(40), "Unrelated PR");
    expect(parseExactHeadPullRequest(JSON.stringify([other]), head)).toBeNull();
    const list = JSON.stringify([other, rawPr(11, head.toUpperCase(), "Exact match")]);
    expect(parseExactHeadPullRequest(list, head)?.number).toBe(11);
  });

  test("readRepoInfo validates gh JSON output and rejects missing or non-boolean isFork", async () => {
    const binDir = mkdtempSync(join(tmpdir(), "captain-gh-test-"));
    const origPath = process.env["PATH"] ?? "";
    const provider = createShipDataProvider();
    const readWith = (extra = "") => {
      const gh = join(binDir, "gh");
      const json = `{"nameWithOwner":"smsunarto/demo",${extra}"defaultBranchRef":{"name":"main"}}`;
      writeFileSync(gh, `#!/bin/sh\nprintf '%s\\n' '${json}'\n`);
      chmodSync(gh, 0o755);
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
    let [livePrHead, checksFail] = [head1, false];
    let liveChecks = makeChecks([
      ["Lint", "passed", `https://github.com/${REPO}/runs/1`],
      ["Test", "passed", `https://github.com/${REPO}/runs/2`],
    ]);
    const compareCalls: { repo: string; baseRef: string; head: string }[] = [];
    const draftPr = (sha: string, n = 285) =>
      makePr(n, sha, { title: "feat(captain): show ship diff", state: "draft" });

    const { host, captainId, task, expectShipOk, shipReview } = await shipSession("1", {
      title: "Ship ask review",
      provider: {
        readPullRequest: async (_r, n) => draftPr(livePrHead, n),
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
        async readChecks(_r, head) {
          expect(head).toBe(head1);
          if (checksFail) throw new Error("GitHub 503");
          return liveChecks;
        },
      },
    });
    attachThread(host, task.id, "thr_impl", "Captain Implement · 1", { parentThreadId: captainId });
    attachThread(host, task.id, "thr_rev", "Captain Review · 1", { parentThreadId: captainId });
    host.report("BBPLUGINS-1", "thr_rev", "Final: 2 findings");
    host.report("BBPLUGINS-1", "thr_rev", "Final: 0 findings");
    attachPr(host, task.id, draftPr(head1), ["thr_impl"]);

    await expectShipOk(head1);
    // Capture ran readCompare once.
    expect(compareCalls).toEqual([{ repo: REPO, baseRef: "main", head: head1 }]);

    // `asks` returns a slim preview (counts only, no commits/files arrays).
    const asks = (await host.callRpc("asks", { captainId })) as {
      items: { ship?: Record<string, unknown> }[];
    };
    const ship = asks.items[0]?.ship;
    expect(ship).toMatchObject({
      path: "pr",
      head: head1,
      commitCount: 1,
      fileCount: 1,
      reviewRounds: 2,
      taskTitle: "Ship ask review",
    });
    expect(ship).not.toHaveProperty("commits");
    expect(ship).not.toHaveProperty("files");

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
      repo: REPO,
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
    const okChecks = makeChecks([
      ["Lint", "passed"],
      ["Test", "passed"],
    ]);
    expect(
      isShipCaution({
        checks: okChecks,
        checksStale: true,
        headMoved: null,
        unavailableReason: null,
      }),
    ).toBe(true);
  });

  test("direct-path reads crew branch from real SDK threads.list environmentBranchName and detects headMoved", async () => {
    const [head, moved] = ["a".repeat(40), "b".repeat(40)];
    let branchHead: string | null = head;
    const { expectShipOk, expectShipRefused, shipReview } = await shipSession("2", {
      title: "Direct ship test",
      description: DIRECT,
      // Real SDK shape: `environmentBranchName` on threads.list (no made-up `environment.cwd`).
      impl: ["thr_impl_direct", "crew/bbp-158"],
      provider: {
        readCompare: async (_r, _b, h) => fileCompare(h, "reviewed.ts"),
        readBranchHead: async (_r, b) => (expect(b).toBe("crew/bbp-158"), branchHead),
      },
    });
    // If crew branch is NOT pushed yet, verdict --ship refuses with crew-branch-missing!
    branchHead = null;
    await expectShipRefused(head, "crew-branch-missing");
    // Once pushed, verdict --ship succeeds and records `crewBranch` in snapshot.
    branchHead = head;
    await expectShipOk(head);
    // Crew branch advances past recordedHead -> shipReview reports headMoved while keeping recordedHead files.
    branchHead = moved;
    const review = await shipReview();
    expect(review.summary).toMatchObject({
      path: "direct",
      pr: null,
      crewBranch: "crew/bbp-158",
      head,
      headMoved: { currentHead: moved, source: "branch" },
    });
    expect(review.summary!.files.map((f) => f.path)).toEqual(["reviewed.ts"]);
  });

  test("shipReview distinguishes liveHead matched, unknown (failed or missing headSha), and moved", async () => {
    const [head1, head2] = ["1".repeat(40), "2".repeat(40)];
    let prMode: "matched" | "throw" | "null" | "no-sha" | "moved" = "matched";
    const { host, expectShipOk, shipReview } = await shipSession("3", {
      pr: makePr(285, head1, { title: "Live head state test" }),
      title: "Live head state test",
      description: PR_DESC,
      provider: {
        readPullRequest: async () => {
          if (prMode === "throw") throw new Error("gh api timeout");
          if (prMode === "null") return null;
          const sha = prMode === "no-sha" ? null : prMode === "moved" ? head2 : head1;
          return makePr(285, sha, { title: "Live head state test" });
        },
        readCompare: async () => fileCompare(head1, "plugins/captain/src/a.ts"),
      },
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
      expect([res.liveHead, res.summary?.headMoved], mode).toEqual([liveHead, headMoved]);
    }
  });

  test("review result cache eviction stays independent of retained check history after TTL expiry", async () => {
    const [passing, failing] = [makeChecks([["Test", "passed"]]), makeChecks([["Test", "failed"]])];
    let [calls, offline, firstFails] = [0, false, false];
    const headOf = (i: number) => i.toString(16).padStart(40, "0");

    const { host, captainId } = await captainSession({
      shipData: makeProvider({
        readBranchHead: async (_r, b) => headOf(Number(b.replace("crew/t", ""))),
        readChecks: async (_r, h) => {
          calls += 1;
          if (offline) throw new Error("GitHub offline");
          return firstFails && h === headOf(1) ? failing : passing;
        },
      }),
    });
    const askIds = Array.from({ length: 65 }, (_, idx) => {
      const [i, head] = [idx + 1, headOf(idx + 1)];
      const summary = makeShipSummary(head, {
        commits: [{ sha: head, subject: `feat: task ${i}` }],
        crewBranch: `crew/t${i}`,
        checks: passing,
        checksCapturedAt: host.now(),
      });
      return openStoredAsk(host.server.store, captainId, {
        taskKey: `BBPLUGINS-${i}`,
        head,
        verdict: "passed",
        shipPath: "direct",
        shipData: JSON.stringify(summary),
        text: `Ship BBPLUGINS-${i}`,
        detail: "Review passed.",
        askedAt: host.now(),
      }).id;
    });
    const read = (i: number) => readShipReview(host, captainId, askIds[i]!);

    // Prime 64 asks with passing checks.
    for (let i = 0; i < 64; i += 1) await read(i);
    expect(calls).toBe(64);
    // Expire the 20s cache window, refresh the first ask with failed CI, then read the 65th ask.
    host.setNow(host.now() + 21_000);
    firstFails = true;
    expect((await read(0)).summary!.checks.status).toBe("failed");
    await read(64);
    expect(calls).toBe(66);
    // Disconnect provider and revisit the first ask immediately: must hit fresh cache (no 67th read).
    offline = true;
    expect((await read(0)).summary).toMatchObject({
      checks: { status: "failed" },
      checksStale: false,
    });
    expect(calls).toBe(66);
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
      num: string,
      extra: string[] = [],
    ) => {
      const { ask, expectShipOk } = await shipSession(num, { repo, pr, description: DIRECT });
      await expectShipOk(head, ...extra);
      expect(ask()).toMatchObject({ shipPath: "pr", options: ["Ship", "Hold"] });
      expect(ask()?.detail).toContain(`Ships PR #${pr.number} into main.`);
    };
    const ext = "get-bb/bb-plugins";
    await expectPrPath(ext, makePr(285, head, { repo: ext, title: "Show work to review" }), "10", [
      "--reason",
      "Direct ship to main.",
    ]);
    for (const repo of [REPO, "Argus-Labs/game-studio"]) {
      const { ask, snapshot, expectShipOk } = await shipSession("11", {
        repo,
        provider: { readBranchHead: async () => head },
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
    await expectPrPath(REPO, makePr(301, head, { title: "Open PR on personal repo" }), "12");
  });

  test("L4: reviewRounds includes the current verdict --ship call when counting from verdict comments", async () => {
    const head = "d".repeat(40);
    const { as, snapshot, expectShipOk } = await shipSession("15", {
      provider: { readBranchHead: async () => head },
      description: DIRECT,
      impl: ["thr_impl_r2", "crew/r2"],
    });
    expectCliOk(
      await as(["verdict", "BBPLUGINS-15", "review", "findings", "--reason", "fix edge"]),
    );
    await expectShipOk(head, "--reason", "clean");
    expect(snapshot().reviewRounds).toBe(2);
  });

  test("a ship ask without stored ship_data reports unavailable without mutating the store", async () => {
    const head = "f".repeat(40);
    const { host, captainId } = await captainSession({ shipData: makeProvider() });
    const ask = openStoredAsk(host.server.store, captainId, {
      taskKey: "BBPLUGINS-50",
      head,
      verdict: "passed",
      shipPath: null,
      shipData: null,
      text: "Merge BBPLUGINS-50: Missing snapshot",
      detail: `Review passed at ${head}.`,
      options: ["Merge", "Hold"],
      askedAt: host.now(),
    });
    const review = await readShipReview(host, captainId, ask.id);
    expect([review.summary, Boolean(review.unavailableReason)]).toEqual([null, true]);
  });

  test("fork owned by smsunarto ships by PR to parent and refuses without an open PR", async () => {
    const head = "c".repeat(40);
    const pr = makePr(77, head, { repo: "get-bb/bb", title: "Upstream fix" });
    const repoInfo = {
      nameWithOwner: "smsunarto/bb",
      isFork: true,
      parent: "get-bb/bb",
      defaultBranch: "main",
    };
    const { host, task, ask, expectShipOk, expectShipRefused } = await shipSession("12", {
      repo: "smsunarto/bb",
      pr,
      attachPr: false,
      provider: { repoInfo },
      description: DIRECT,
    });
    await expectShipRefused(head, "is a fork (ships by PR to get-bb/bb)");
    attachPr(host, task.id, pr);
    await expectShipOk(head);
    expect(ask()).toMatchObject({ shipPath: "pr" });
  });

  describe("pull request lookups Tasks could not read", () => {
    const HEAD = "f".repeat(40);
    const PR = makePr(310, HEAD, { title: "Implement PR" });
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
        if (o?.withPr) attachPr(h, t, PR, ["thr_impl"]);
        if (o?.fault) h.threadFaults.get = o.fault;
        return [id];
      };
    /** A task with its Implement thread's PR #310 attached, on a repo that ships by PR. */
    const prTask = (num: string, provider: Partial<ShipDataProvider> = {}) =>
      shipSession(num, {
        pr: PR,
        attachPr: false,
        provider,
        description: PR_DESC,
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
    ])("ignores unread %s and ships PR #310", async (_name, num, withPr, setup) => {
      const { host, captainId, task, ask, expectShipOk } = await prTask(
        num,
        withPr ? {} : { findPullRequestForHead: async () => PR },
      );
      if (withPr) attachPr(host, task.id, PR, ["thr_impl"]);
      host.tasks.unavailablePullRequestThreads.set(task.id, setup(host, captainId, task.id));
      expect((await expectShipOk(HEAD)).stderr).toBe("");
      expect(ask()).toMatchObject({ shipPath: "pr" });
      expect(ask()?.detail).toContain("Ships PR #310 into main.");
    });

    const unavail = (id: string, rest: string) =>
      `pull request lookup unavailable for ${id}, ${rest}`;
    const err500 = Object.assign(new Error("bb answered 500"), { status: 500 });
    test.each<readonly [string, string, UnreadSetup, readonly string[], readonly string[]]>([
      [
        "Implement thread",
        "63",
        rev("thr_old_review", true, ["thr_impl"]),
        [
          unavail("thr_impl", "BBPLUGINS-63's Implement thread"),
          "wake thr_impl's host so Tasks can read its PR",
          "bb tasks detach BBPLUGINS-63 --thread thr_impl",
        ],
        ["thr_old_review", "retry"],
      ],
      [
        "thread bb cannot read",
        "67",
        free("thr_unread", { withPr: true, fault: err500 }),
        [
          unavail("thr_unread", "and bb could not read the thread (bb answered 500)"),
          "bb could not read thr_unread; if it can't own the change, detach it: bb tasks detach BBPLUGINS-67 --thread thr_unread",
        ],
        ["wake"],
      ],
      [
        "live thread outside crew",
        "64",
        free("thr_outsider", { withPr: true }),
        [unavail("thr_outsider", "a live thread outside the crew on BBPLUGINS-64")],
        [],
      ],
    ])("refuses unread %s without mutating state", async (_n, num, setup, expectIn, expectOut) => {
      const { host, captainId, task, expectShipRefused } = await prTask(num);
      host.tasks.unavailablePullRequestThreads.set(task.id, setup(host, captainId, task.id));
      await expectShipRefused(HEAD, expectIn, expectOut);
    });
  });

  describe("fails closed on every error path without mutating Tasks or opening an ask", () => {
    const H = "e".repeat(40);
    const BR: ProviderOverrides = { readBranchHead: async () => H };
    const NEG = 'brief Remote: line does not affirm "direct ship"';
    type FailOpts = Pick<ShipOpts, "repoFile" | "description" | "provider" | "impl"> & {
      setup?: (h: CaptainHost, tid: string) => void;
    };
    const r = (name: string, num: string, err: string, o: FailOpts = {}) =>
      [name, num, err, o] as const;
    test.each([
      r("1. listTaskPullRequests throws", "30", "could not read pull requests", {
        setup: (h) => void h.tasks.failing.add("listTaskPullRequests"),
      }),
      r(
        "2. unavailableThreadIds names thread",
        "31",
        "pull request lookup unavailable for thr_asleep01",
        {
          impl: ["thr_asleep01", "crew/asleep"],
          setup: (h, t) => void h.tasks.unavailablePullRequestThreads.set(t, ["thr_asleep01"]),
        },
      ),
      r("3. findPullRequestForHead throws", "32", `gh pr list on ${REPO} failed`, {
        provider: { findPullRequestForHead: failWith("gh rate limited") },
      }),
      r("4. attached PR wrong repo", "33", `belongs to other/repo, not ${REPO}`, {
        setup: (h, t) =>
          void attachPr(h, t, makePr(5, null, { repo: "other/repo", title: "Wrong repo" })),
      }),
      r("5. gh pr view fails on attached PR", "34", `gh pr view #12 on ${REPO} failed`, {
        description: "",
        provider: { readPullRequest: failWith("gh pr view 500") },
        setup: (h, t) => void attachPr(h, t, makePr(12, null, { title: "Unverified" })),
      }),
      r("6. readCompare snapshot fails", "35", "cannot capture ship snapshot", {
        impl: ["thr_impl_cmp_fail", "crew/cmp-fail"],
        provider: { ...BR, readCompare: failWith("404 commit not found on remote") },
      }),
      r("7a. M1 crewSnapshot fails", "351", "could not read crew threads", {
        impl: ["thr_impl_m1", "crew/x"],
        provider: BR,
        setup: (h) => void h.tasks.failing.add("crewSnapshot"),
      }),
      r("7b. M1 no Implement crew branch", "352", "has no Implement crew branch", { provider: BR }),
      r("8a. BBPLUGINS-36 negated Remote", "36", NEG, { description: "Remote: no direct ship\n" }),
      r("8b. BBPLUGINS-361 negated Remote", "361", NEG, {
        description: "Remote: direct ship not allowed\n",
      }),
      r("8c. BBPLUGINS-362 negated Remote", "362", NEG, {
        description: "Remote: direct ship? no, open a PR\n",
      }),
      r("9a. BBPLUGINS-37 missing Repo", "37", "has no Repo: <owner>/<repo> line", {
        repoFile: null,
      }),
      r("9b. BBPLUGINS-38 multiple Repo", "38", "has 2 Repo: lines", {
        repoFile: "Repo: smsunarto/a\nRepo: smsunarto/b\n",
      }),
      r("9c. BBPLUGINS-39 gh repo view fail", "39", "gh repo view", {
        provider: { repoInfo: new Error("gh auth failed") },
      }),
    ])("%s", async (_name, num, expectedErr, o) => {
      const { host, task, expectShipRefused } = await shipSession(num, {
        ...o,
        description: o.description ?? "Remote: direct ship\n",
      });
      o.setup?.(host, task.id);
      await expectShipRefused(H, expectedErr);
    });
  });
});

test("repo list queries the server policy for one repo and the skill delegates to it", async () => {
  const skill = readFileSync(
    new URL("../../skills/captain-ship/SKILL.md", import.meta.url),
    "utf8",
  ).toLowerCase();
  expect(skill).toContain("bb captain repo list --repo");
  expect(skill).toContain("](direct-ship.md)");
  for (const name of [...DIRECT_SHIP_OWNERS, ...DIRECT_SHIP_REPOS])
    expect(skill).not.toContain(name);
  const readRepoInfo = vi.fn(async (nameWithOwner: string) => ({
    nameWithOwner,
    isFork: nameWithOwner.endsWith("/fork"),
    parent: nameWithOwner.endsWith("/fork") ? "other/base" : null,
    defaultBranch: "main",
  }));
  const { as } = await captainSession({ shipData: makeProvider({ readRepoInfo }) });
  expectCliOk(await as(["repo", "list"]));
  expectCliRefused(await as(["repo", "list", "--repo", "bad"]), "owner/repo");
  expect(readRepoInfo).not.toHaveBeenCalled();
  readRepoInfo.mockRejectedValueOnce(new Error("unavailable"));
  expectCliRefused(await as(["repo", "list", "--repo", "smsunarto/demo"]), "Cannot verify");
  for (const nameWithOwner of [
    "smsunarto/demo",
    "smsunarto/fork",
    "other/demo",
    "Argus-Labs/game-studio",
  ]) {
    const args = ["repo", "list", "--repo", nameWithOwner];
    const isFork = nameWithOwner.endsWith("/fork");
    const shipPath = isDirectShipRepo({ nameWithOwner, isFork }) ? "direct" : "pr";
    expect((await as(args)).stdout).toContain(nameWithOwner + "  " + shipPath);
    expect(JSON.parse((await as([...args, "--json"])).stdout).results).toMatchObject([
      { nameWithOwner, isFork, shipPath },
    ]);
  }
});

test("direct shipping routes already-landed heads through CI and skips Go live on failure", () => {
  const doc = readFileSync(
    new URL("../../skills/captain-ship/direct-ship.md", import.meta.url),
    "utf8",
  );
  const rows = doc
    .split("\n")
    .filter((line) => line.includes("status: already-landed") && line.startsWith("|"));
  expect(rows).toHaveLength(2);
  expect(rows[0]).toContain("Ship direct step 4");
  expect(rows[1]).toContain("Ship direct step 3");
  expect(doc.match(/\[Go live\]/gu)).toHaveLength(1);
  expect(doc).toMatch(/If a run fails.*skip Go live.*\[Finish\]\(SKILL.md#finish\)/u);
  expect(doc).toMatch(
    /if the repo reloads or deploys.*\[Go live\]\(SKILL.md#go-live\).*\[Finish\]/u,
  );
  expect(doc.trim()).toMatch(/Otherwise.*\[Finish\]\(SKILL.md#finish\)\.$/u);
});
