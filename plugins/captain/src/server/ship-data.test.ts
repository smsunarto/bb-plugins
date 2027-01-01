// These downstream tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: (await import("../../test/verified-round.ts")).verifiedRound,
}));
import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vite-plus/test";
import {
  type ShipCheckItem,
  type ShipChecks,
  type ShipPullRequest,
  type ShipReviewResult,
  type ShipSummary,
} from "../core/ship.ts";
import { DIRECT_SHIP_OWNERS, DIRECT_SHIP_REPOS, isDirectShipRepo } from "./ship-data.ts";
import { type ShipDataProvider, type ShipRepoInfo } from "./forge.ts";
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
  seedIssueThread,
  writeDrive,
  type CaptainHost,
} from "../../test/test-host.ts";

const REPO = "smsunarto/bb-plugins";
const PR_DESC = "Target branch: main\nRemote: yes\n";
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
  if (!role) return;
  const captainId = roleCaptainId ?? thread.parentThreadId!;
  const taskKey = h.tasks.tasks.find((t) => t.id === tid)!.key;
  seedIssueThread(h.server.store, captainId, { threadId: id, taskId: tid, taskKey, role });
  const crew = { captainId, role, rung: null, baseBranch: "main" };
  seedCrewRole(h.server.store, captainId, { threadId: id, ...crew });
  h.metadata.set(`${id} captain`, {
    crew: { ...crew, taskId: tid, taskKey, issueId: tid, issueKey: taskKey },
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
  const taskKey = `BBP-${num}`;
  const session = await captainSession({
    shipData: makeProvider({
      ...(pr && { readPullRequest: async (_r, n) => (n === pr.number ? pr : null) }),
      ...opts.provider,
    }),
  });
  const { host, captainId, as } = session;
  const repoFile = opts.repoFile === undefined ? `Repo: ${opts.repo ?? REPO}\n` : opts.repoFile;
  if (repoFile !== null) writeDrive(host, captainId, "repos/BBP.md", repoFile);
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

describe("snapshot-only shipReview", () => {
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

  test.each(["merged", "closed"] as const)(
    "shipReady never ships a %s pull request, whatever the user had read",
    async (state) => {
      const head = "1".repeat(40);
      let now: "open" | typeof state = "open";
      const { host, captainId, ask, expectShipOk } = await shipSession("3", {
        pr: makePr(285, head, { title: "Live state test" }),
        title: "Live state test",
        description: PR_DESC,
        provider: {
          readPullRequest: async () => makePr(285, head, { title: "Live state test", state: now }),
          readCompare: async () => fileCompare(head, "plugins/captain/src/a.ts"),
        },
      });
      await expectShipOk(head);
      now = state;
      const reason = `Already ${state}`;
      for (const seen of [{}, { seen: reason }, { seen: "Blocker" }])
        expect(
          await host.callRpc("shipReady", { captainId, askIds: ["a1"], ...seen }),
        ).toMatchObject({ results: [{ askId: "a1", state: "stopped", reason, over: true }] });
      expect(ask()!.answer).toBeNull();
    },
  );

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
        taskKey: `BBP-${i}`,
        head,
        verdict: "passed",
        shipPath: "direct",
        shipData: JSON.stringify(summary),
        text: `Ship BBP-${i}`,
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
      description: PR_DESC,
    });
    await expectShipRefused(head, "is a fork (ships by PR to get-bb/bb)");
    attachPr(host, task.id, pr);
    await expectShipOk(head);
    expect(ask()).toMatchObject({ shipPath: "pr" });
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
