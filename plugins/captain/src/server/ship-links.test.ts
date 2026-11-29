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
import type { ShipDataProvider } from "./ship-data.ts";
import {
  extractTurnTerminalAgentMessages,
  matchesAskMessage,
  resolveAndPersistShipAskMessages,
} from "./ship-links.ts";
import { captainHost, newCaptain } from "./test-host.ts";

const HEAD = "a".repeat(40);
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

  test("derivePrChangeKey builds deterministic gh: key for same-repo and fork PRs, else null", () => {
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

    // Falls back to crewBranch when PR metadata lacks headBranch/headOwner.
    const legacyPr: ShipPullRequest = {
      number: 297,
      title: "Legacy",
      url: "https://github.com/smsunarto/bb-plugins/pull/297",
      state: "open",
      baseBranch: "main",
      headSha: HEAD,
    };
    expect(
      derivePrChangeKey({ repo: "smsunarto/bb-plugins", pr: legacyPr, crewBranch: "scott/legacy" }),
    ).toBe("gh:smsunarto/bb-plugins:smsunarto:scott/legacy");

    // Returns null when no branch name exists or repo is unsafe or branch contains `:`.
    expect(derivePrChangeKey({ repo: "smsunarto/bb-plugins", pr: legacyPr })).toBeNull();
    expect(derivePrChangeKey({ repo: "owner/repo/../../settings", pr: sameRepo })).toBeNull();
    expect(
      derivePrChangeKey({
        repo: "smsunarto/bb-plugins",
        pr: { ...sameRepo, headBranch: "bad:branch" },
      }),
    ).toBeNull();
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

  test("buildSourceControlLink and buildReviewLink handle PR, PR fallback, direct pinned compare, message, task, and null", () => {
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
        crewBranch: null,
        pr: prWithBranch,
        sourceControlKey: null,
      }),
    ).toEqual({
      kind: "change",
      key: "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185",
      href: sourceControlReviewUrl("gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185"),
      label: "PR #300",
    });

    // PR with no deterministic key falls back to GitHub PR URL.
    expect(
      buildSourceControlLink({
        path: "pr",
        head: HEAD,
        targetBranch: "main",
        repo: "smsunarto/bb-plugins",
        crewBranch: null,
        pr: { ...prWithBranch, headBranch: null, headOwner: null },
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
        crewBranch: "scott/direct",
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

    expect(
      buildReviewLink({
        captainId: "thr_cap",
        captainProjectId: "proj_cap",
        messageSeq: null,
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

  test("extractTurnTerminalAgentMessages keeps only top-level, non-suppressed, turn-terminal messages", () => {
    const messages = extractTurnTerminalAgentMessages([
      // Turn 1: subagent message + mid-turn narration + tool call + suppressed + final terminal message
      { type: "turn/started", seq: 10, createdAt: 1000, data: {} },
      {
        type: "item/completed",
        seq: 11,
        createdAt: 1100,
        data: {
          item: { type: "agentMessage", parentToolCallId: "tc_sub", text: "Subagent BBP-185" },
        },
      },
      {
        type: "item/completed",
        seq: 12,
        createdAt: 1200,
        parentToolCallId: "tc_sub2",
        data: { item: { type: "agentMessage", text: "Row-level subagent BBP-185" } },
      },
      {
        type: "item/completed",
        seq: 13,
        createdAt: 1300,
        data: { item: { type: "agentMessage", text: "Mid-turn BBP-185 before tool call" } },
      },
      {
        type: "item/completed",
        seq: 14,
        createdAt: 1400,
        data: { item: { type: "commandExecution", command: "bb tasks show BBP-185" } },
      },
      {
        type: "item/completed",
        seq: 15,
        createdAt: 1500,
        data: {
          item: {
            type: "agentMessage",
            presentation: { suppress: true },
            text: "Suppressed BBP-185",
          },
        },
      },
      {
        type: "item/completed",
        seq: 16,
        createdAt: 1600,
        data: { item: { type: "agentMessage", text: "Final top-level BBP-185 reply" } },
      },
      // Subagent turn/completed must not affect top-level turn
      { type: "turn/completed", seq: 17, createdAt: 1650, parentToolCallId: "tc_sub", data: {} },
      { type: "turn/completed", seq: 18, createdAt: 1700, data: {} },
      // Turn 2: narration followed by tool call with NO final reply -> must NOT match
      { type: "turn/started", seq: 20, createdAt: 2000, data: {} },
      {
        type: "item/completed",
        seq: 21,
        createdAt: 2100,
        data: { item: { type: "agentMessage", text: "Checking BBP-186..." } },
      },
      {
        type: "item/completed",
        seq: 22,
        createdAt: 2200,
        data: { item: { type: "mcpToolCall", tool: "check" } },
      },
      { type: "turn/completed", seq: 23, createdAt: 2300, data: {} },
    ]);

    expect(messages).toEqual([{ seq: 16, createdAt: 1600, text: "Final top-level BBP-185 reply" }]);
  });
});

describe("ship-ask link persistence, bounds, and evict race", () => {
  test("PR path derives deterministic ChangeKey without RPCs, falls back to task page before idle, persists seq once on idle, and never rescans", async () => {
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

    // Before Captain finishes replying, shipReview falls back to task detail page with 0 event scans.
    const beforeIdle = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;
    const expectedKey = "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185";
    expect(beforeIdle.links).toEqual({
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
    expect(host.eventListCalls).toHaveLength(0);

    // Emit pre-ask message, subagent message, mid-turn message + tool, and final presenting message.
    host.events.set(captainId, [
      {
        type: "item/completed",
        seq: 5,
        createdAt: ask.askedAt - 500,
        data: { item: { type: "agentMessage", text: "Earlier BBPLUGINS-10 note" } },
      },
      { type: "turn/started", seq: 8, createdAt: ask.askedAt - 100, data: {} },
      {
        type: "item/completed",
        seq: 9,
        createdAt: ask.askedAt + 10,
        data: {
          item: { type: "agentMessage", parentToolCallId: "tc_1", text: "Subagent BBPLUGINS-10" },
        },
      },
      {
        type: "item/completed",
        seq: 10,
        createdAt: ask.askedAt + 20,
        data: { item: { type: "agentMessage", text: "Fetching details for BBPLUGINS-10..." } },
      },
      {
        type: "item/completed",
        seq: 11,
        createdAt: ask.askedAt + 30,
        data: { item: { type: "commandExecution", command: "bb tasks show BBPLUGINS-10" } },
      },
      {
        type: "item/completed",
        seq: 12,
        createdAt: ask.askedAt + 50,
        data: { item: { type: "agentMessage", text: "Ready to ship BBPLUGINS-10 (PR #297)." } },
      },
      { type: "turn/completed", seq: 13, createdAt: ask.askedAt + 60, data: {} },
    ]);

    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
      lastAssistantText: "Ready to ship BBPLUGINS-10 (PR #297).",
    } as never);

    expect(host.eventListCalls).toHaveLength(1);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(12);

    const afterIdle = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;
    expect(afterIdle.links?.review).toEqual({
      kind: "message",
      projectId: captainHomeProject,
      threadId: captainId,
      seq: 12,
    });

    // Queue item also exposes messageSeq and captainProjectId.
    const asks = (await host.callRpc("asks", { captainId })) as {
      items: { id: string; messageSeq?: number | null; captainProjectId?: string | null }[];
    };
    expect(asks.items[0]?.messageSeq).toBe(12);
    expect(asks.items[0]?.captainProjectId).toBe(captainHomeProject);

    // Subsequent unrelated thread.idle and later shipReview calls NEVER rescan or overwrite seq 12.
    host.events.get(captainId)!.push(
      { type: "turn/started", seq: 20, createdAt: ask.askedAt + 5_000, data: {} },
      {
        type: "item/completed",
        seq: 21,
        createdAt: ask.askedAt + 5_100,
        data: { item: { type: "agentMessage", text: "Later routine mentioning BBPLUGINS-10" } },
      },
      { type: "turn/completed", seq: 22, createdAt: ask.askedAt + 5_200, data: {} },
    );
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
      lastAssistantText: "Later routine mentioning BBPLUGINS-10",
    } as never);

    expect(host.eventListCalls).toHaveLength(1);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(12);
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

    const review = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;
    expect(review.links).toEqual({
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
    const captainHomeProject = host.server.store.captain(captainId)!.homeProjectId;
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
    host.events.set(captainId, [
      {
        type: "item/completed",
        seq: 33,
        createdAt: ask.askedAt + 100,
        data: { item: { type: "agentMessage", text: "Presenting BBPLUGINS-12 for ship." } },
      },
      { type: "turn/completed", seq: 34, createdAt: ask.askedAt + 120, data: {} },
    ]);
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
      lastAssistantText: "Presenting BBPLUGINS-12 for ship.",
    } as never);
    expect(host.server.store.ask("a1")?.messageSeq).toBe(33);

    // A fresh shipReview immediately after idle starts a new request (does NOT join staleInFlight)
    // and resolves with the persisted message link.
    const freshReview = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;
    expect(freshReview.links?.review).toEqual({
      kind: "message",
      projectId: captainHomeProject,
      threadId: captainId,
      seq: 33,
    });

    // Now finish the stale first in-flight request; it must NOT overwrite reviewCache.
    resolveDeferredChecks({
      status: "passed",
      passed: 2,
      pending: 0,
      failed: 0,
      total: 2,
      items: [],
    });
    await staleInFlight;

    const cachedAfterStaleSettled = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;
    expect(cachedAfterStaleSettled.links?.review).toEqual({
      kind: "message",
      projectId: captainHomeProject,
      threadId: captainId,
      seq: 33,
    });
  });

  test("bounded backward scan stops once events pass askedAt", async () => {
    const pages = new Map<
      number,
      { type: string; seq: number; createdAt: number; data: unknown }[]
    >();
    const allEvents: { type: string; seq: number; createdAt: number; data: unknown }[] = [];
    // 250 events: seqs 0..99 are BEFORE askedAt (t < 10_000), seqs 100..249 are AFTER askedAt.
    for (let seq = 0; seq < 250; seq += 1) {
      allEvents.push({
        type: "item/completed",
        seq,
        createdAt: seq < 100 ? 5_000 + seq : 10_000 + seq,
        data: { item: { type: "commandExecution", command: "noop" } },
      });
    }
    pages.set(0, allEvents);

    let listCalls = 0;
    const bb = {
      sdk: {
        threads: {
          events: {
            list: async (args: { beforeSeq?: string; limit?: string }) => {
              listCalls += 1;
              const before = args.beforeSeq === undefined ? Infinity : Number(args.beforeSeq);
              const limit = Number(args.limit ?? "100");
              return allEvents
                .filter((e) => e.seq < before)
                .reverse()
                .slice(0, limit);
            },
          },
        },
      },
    } as never;
    const store = {
      setAskMessageSeqOnce: () => true,
    };

    // Page 1 returns seqs 249..150 (all >= 10_000). Page 2 returns seqs 149..50 (passes < 10_000 and stops!).
    // Page 3 (seqs 49..0) must NEVER be fetched.
    const persisted = await resolveAndPersistShipAskMessages(bb, store, "thr_cap", [
      { id: "a1", taskKey: "BBP-185", askedAt: 10_000, messageSeq: null },
    ]);
    expect(persisted).toEqual([]);
    expect(listCalls).toBe(2);
  });
});
