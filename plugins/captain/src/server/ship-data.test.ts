// These downstream tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: (await import("../../test/verified-round.ts")).verifiedRound,
}));
import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vite-plus/test";
import { type ShipPullRequest, type ShipReviewResult, type ShipSummary } from "../core/ship.ts";
import { DIRECT_SHIP_OWNERS, DIRECT_SHIP_REPOS, isDirectShipRepo } from "./ship-data.ts";
import { type ShipDataProvider, type ShipRepoInfo } from "./forge.ts";
import {
  attachPr as attachTaskPr,
  captainSession,
  expectCliOk,
  expectCliRefused,
  makeCompare as baseCompare,
  makeShipProvider,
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
