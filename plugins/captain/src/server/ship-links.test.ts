import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  githubCompareUrl,
  sourceControlReviewUrl,
  taskDetailUrl,
  threadMessageUrl,
  type ShipPullRequest,
  type ShipReviewResult,
} from "../contract/ship.ts";
import type { ShipDataProvider } from "./ship-data.ts";
import { directGithubChangeKey, matchesAskMessage, pickCrewFinalReport } from "./ship-links.ts";
import { captainHost, newCaptain } from "./test-host.ts";

const HEAD = "a".repeat(40);
const MERGE_BASE = "b".repeat(40);

function makeProvider(overrides: Partial<ShipDataProvider> = {}): ShipDataProvider {
  const defaultPr: ShipPullRequest = {
    number: 297,
    title: "feat(captain): ship ask links",
    url: "https://github.com/smsunarto/bb-plugins/pull/297",
    state: "open",
    baseBranch: "main",
    headSha: HEAD,
  };
  return {
    async readRepoInfo(repo) {
      return { nameWithOwner: repo, isFork: false, parent: null, defaultBranch: "main" };
    },
    async readPullRequest() {
      return defaultPr;
    },
    async findPullRequestForHead() {
      return null;
    },
    async readCompare() {
      return {
        mergeBase: MERGE_BASE,
        commits: [{ sha: HEAD, subject: "feat(captain): add ship-ask links" }],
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
      return {
        status: "passed",
        passed: 2,
        pending: 0,
        failed: 0,
        total: 2,
        items: [{ name: "Tests", state: "passed", url: null }],
      };
    },
    async readBranchHead() {
      return HEAD;
    },
    ...overrides,
  };
}

function writeRepoDoc(
  host: Awaited<ReturnType<typeof captainHost>>,
  captainId: string,
  repo: string,
) {
  const dir = join(host.storageRoot, captainId, "repos");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "BBPLUGINS.md"), `Repo: ${repo}\n`, "utf8");
}

describe("ship-links pure helpers & URL builders", () => {
  test("sourceControlReviewUrl double-encodes ChangeKey for Source Control's navPanel route", () => {
    const key = "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185";
    const url = sourceControlReviewUrl(key);
    expect(url).toBe(
      `/plugins/source-control/source-control/c/${encodeURIComponent(encodeURIComponent(key))}/overview`,
    );
    // Double decoding the 2nd subPath segment recovers the exact ChangeKey.
    const segment = url.split("/c/")[1]!.split("/")[0]!;
    expect(decodeURIComponent(decodeURIComponent(segment))).toBe(key);
  });

  test("threadMessageUrl includes project path for project threads and omits it for personal/null", () => {
    expect(threadMessageUrl("proj_abc", "thr_cap", 42)).toBe(
      "/projects/proj_abc/threads/thr_cap#msg=42",
    );
    expect(threadMessageUrl(null, "thr_cap", 42)).toBe("/threads/thr_cap#msg=42");
    expect(threadMessageUrl("proj_personal", "thr_cap", 42)).toBe("/threads/thr_cap#msg=42");
  });

  test("githubCompareUrl and taskDetailUrl encode path segments safely", () => {
    expect(githubCompareUrl("smsunarto/bb-plugins", "release/1.0", HEAD)).toBe(
      `https://github.com/smsunarto/bb-plugins/compare/release%2F1.0...${HEAD}`,
    );
    expect(taskDetailUrl("BBP-185")).toBe("/plugins/scott-tasks/tasks/task/BBP-185");
  });

  test("directGithubChangeKey derives lowercased repo/owner while preserving branch case", () => {
    expect(directGithubChangeKey("Smsunarto/BB-Plugins", "scott/Feature-X")).toBe(
      "gh:smsunarto/bb-plugins:smsunarto:scott/Feature-X",
    );
    expect(directGithubChangeKey("invalid", "main")).toBeNull();
    expect(directGithubChangeKey(null, "main")).toBeNull();
    expect(directGithubChangeKey("a/b", null)).toBeNull();
  });

  test("matchesAskMessage matches task key or ask id on word boundaries without substring false positives", () => {
    expect(
      matchesAskMessage("Ready to ship BBP-185 — screenshots attached.", {
        askId: "a1",
        taskKey: "BBP-185",
      }),
    ).toBe(true);
    expect(
      matchesAskMessage("Opened ship ask (a1) with Acceptance card.", {
        askId: "a1",
        taskKey: "BBP-185",
      }),
    ).toBe(true);
    // Bounded tokens: a1 must not match a10 or a hex SHA; BBP-18 must not match BBP-185.
    expect(
      matchesAskMessage("Ask a10 at commit da1b2c3 for BBP-1850.", {
        askId: "a1",
        taskKey: "BBP-18",
      }),
    ).toBe(false);
    expect(matchesAskMessage("Unrelated reply.", { askId: "a1", taskKey: null })).toBe(false);
  });

  test("pickCrewFinalReport prefers crew Final comments with attachments at head, ignores Captain comments", () => {
    const captainId = "thr_cap";
    const oldFinal = {
      id: "c1",
      body: "Final: round 1 at 1111111",
      authorName: "Implement",
      kind: "agent",
      threadId: "thr_impl",
      attachments: [
        { id: "att1", fileName: "old.png", mime: "image/png", sizeBytes: 100, isImage: true },
      ],
    };
    const headFinalWithShot = {
      id: "c2",
      body: `Final: round 2 at ${HEAD.slice(0, 7)}`,
      authorName: "Implement",
      kind: "agent",
      threadId: "thr_impl",
      attachments: [
        { id: "att2", fileName: "desktop.png", mime: "image/png", sizeBytes: 200, isImage: true },
      ],
    };
    const reviewFinalNoShot = {
      id: "c3",
      body: `Final: Review passed at ${HEAD.slice(0, 7)}`,
      authorName: "Review",
      kind: "agent",
      threadId: "thr_rev",
      attachments: [],
    };
    const captainComment = {
      id: "c4",
      body: "Final: Captain note",
      authorName: "Captain",
      kind: "agent",
      threadId: captainId,
      attachments: [
        { id: "att3", fileName: "cap.png", mime: "image/png", sizeBytes: 50, isImage: true },
      ],
    };

    expect(
      pickCrewFinalReport(
        [oldFinal, headFinalWithShot, reviewFinalNoShot, captainComment],
        captainId,
        HEAD,
      )?.id,
    ).toBe("c2");
    expect(pickCrewFinalReport([reviewFinalNoShot, captainComment], captainId, HEAD)?.id).toBe(
      "c3",
    );
    expect(pickCrewFinalReport([captainComment], captainId, HEAD)).toBeNull();
  });
});

describe("ship-ask link resolution (found, override, fallback, none, PR & direct)", () => {
  test("PR path resolves Source Control change key and auto-resolves first Captain presenting message", async () => {
    const host = await captainHost({ shipData: makeProvider() });
    const captainId = await newCaptain(host);
    writeRepoDoc(host, captainId, "smsunarto/bb-plugins");

    const task = host.addTask("BBPLUGINS-10", {
      title: "Ship ask links",
      description: "Target branch: main\nRemote: yes: push the branch and open a draft PR.",
    });
    const impl = host.addThread({
      id: "thr_impl10",
      parentThreadId: captainId,
      environmentBranchName: "scott/bbp-185",
    });
    host.attach(task.id, impl.id, "Implement");
    host.tasks.pullRequests.set(task.id, [
      {
        url: "https://github.com/smsunarto/bb-plugins/pull/297",
        number: 297,
        title: "feat(captain): ship ask links",
        state: "open",
        threadIds: [impl.id],
      },
    ]);

    const scKey = "gh:smsunarto/bb-plugins:smsunarto:scott/bbp-185";
    host.sourceControl.call = (method, input) => {
      if (method === "legacyChange") {
        const keys = input["keys"] as string[];
        return Object.fromEntries(keys.map((k) => [k, { key: scKey, problem: null }]));
      }
      if (method === "changeDetail") {
        const keys = input["keys"] as string[];
        return Object.fromEntries(keys.map((k) => [k, { state: "change" }]));
      }
      throw new Error(`unexpected sc method ${method}`);
    };

    host.setNow(10_000);
    const verdict = await host.harness.behavior.runCli(
      ["verdict", "BBPLUGINS-10", "review", "passed", "--head", HEAD, "--ship", "--json"],
      { threadId: captainId },
    );
    expect(verdict.exitCode).toBe(0);

    // Events on Captain thread:
    // - seq 5: before ask.askedAt (must be ignored even though it names BBPLUGINS-10)
    // - seq 8: after ask.askedAt, unrelated message (must be ignored)
    // - seq 12: first presenting message naming BBPLUGINS-10 (must be chosen!)
    // - seq 18: second message naming BBPLUGINS-10 (must NOT replace seq 12)
    host.events.set(captainId, [
      {
        type: "item/completed",
        seq: 5,
        createdAt: 9_000,
        data: { item: { type: "agentMessage", text: "Started BBPLUGINS-10" } },
      },
      {
        type: "item/completed",
        seq: 8,
        createdAt: 10_500,
        data: { item: { type: "agentMessage", text: "Checking another task." } },
      },
      {
        type: "item/completed",
        seq: 12,
        createdAt: 11_000,
        data: {
          item: { type: "agentMessage", text: "BBPLUGINS-10 is ready to ship with screenshots." },
        },
      },
      {
        type: "item/completed",
        seq: 18,
        createdAt: 12_000,
        data: { item: { type: "agentMessage", text: "Follow-up on BBPLUGINS-10." } },
      },
    ]);

    const review = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;

    expect(review.summary?.sourceControlKey).toBe(scKey);
    expect(review.links).toEqual({
      sourceControl: {
        kind: "change",
        key: scKey,
        href: sourceControlReviewUrl(scKey),
        label: "PR #297",
      },
      review: {
        kind: "message",
        threadId: captainId,
        seq: 12,
      },
    });

    // `bb captain ask link a1 --message 18` overrides auto-resolution and updates asks queue.
    const linked = await host.harness.behavior.runCli(
      ["ask", "link", "a1", "--message", "18", "--json"],
      { threadId: captainId },
    );
    expect(linked.exitCode).toBe(0);
    const linkedJson = JSON.parse(linked.stdout) as {
      results: { state: string; messageSeq: number | null }[];
    };
    expect(linkedJson.results[0]?.state).toBe("linked");
    expect(linkedJson.results[0]?.messageSeq).toBe(18);

    const asks = (await host.callRpc("asks", { captainId })) as {
      items: {
        id: string;
        messageSeq?: number | null;
        ship?: { sourceControlKey?: string | null };
      }[];
    };
    expect(asks.items[0]?.messageSeq).toBe(18);
    expect(asks.items[0]?.ship?.sourceControlKey).toBe(scKey);

    const reviewAfterOverride = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;
    expect(reviewAfterOverride.links?.review).toEqual({
      kind: "message",
      threadId: captainId,
      seq: 18,
    });
  });

  test("Direct path resolves Source Control via changeForThread (+ refreshThread on pending) and falls back to crew Final report with attachments", async () => {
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
      environmentBranchName: "scott/direct-feature",
    });
    host.attach(task.id, impl.id, "Implement");
    host.tasks.comments.push({
      id: "cmt_final",
      taskId: task.id,
      body: `Final: implemented direct ship at ${HEAD.slice(0, 7)}\n\nAll checks passed.`,
      authorName: "Implement",
      source: "agent",
      threadId: impl.id,
      notifyParent: true,
      delivery: { state: "delivered" },
      createdAt: "2026-11-28T23:00:00Z",
      attachments: [
        {
          id: "att_shot",
          fileName: "desktop.png",
          mime: "image/png",
          sizeBytes: 42_000,
          isImage: true,
        },
      ],
    });

    const scKey = "gh:smsunarto/bb-plugins:smsunarto:scott/direct-feature";
    let refreshed = false;
    host.sourceControl.call = (method, input) => {
      if (method === "changeForThread") {
        return {
          [impl.id]: refreshed ? { state: "checkout", key: scKey } : { state: "pending" },
        };
      }
      if (method === "refreshThread") {
        refreshed = true;
        return { ok: true };
      }
      if (method === "changeDetail") {
        const keys = input["keys"] as string[];
        return Object.fromEntries(keys.map((k) => [k, { state: "change" }]));
      }
      throw new Error(`unexpected sc method ${method}`);
    };

    host.setNow(20_000);
    const verdict = await host.harness.behavior.runCli(
      ["verdict", "BBPLUGINS-11", "review", "passed", "--head", HEAD, "--ship", "--json"],
      { threadId: captainId },
    );
    expect(verdict.exitCode).toBe(0);
    expect(refreshed).toBe(true);

    // No Captain presenting message yet -> falls back to crew Final report with attachment.
    const review = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;

    expect(review.links).toEqual({
      sourceControl: {
        kind: "change",
        key: scKey,
        href: sourceControlReviewUrl(scKey),
        label: "scott/direct-feature",
      },
      review: {
        kind: "task-report",
        taskKey: "BBPLUGINS-11",
        taskHref: "/plugins/scott-tasks/tasks/task/BBPLUGINS-11",
        commentId: "cmt_final",
        authorName: "Implement",
        body: `Final: implemented direct ship at ${HEAD.slice(0, 7)}\n\nAll checks passed.`,
        attachments: [
          {
            id: "att_shot",
            fileName: "desktop.png",
            mime: "image/png",
            sizeBytes: 42_000,
            isImage: true,
            url: "/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=att_shot",
          },
        ],
      },
    });

    // Once Captain finishes its reply and transitions to idle, cache evicts and review upgrades to the message link.
    host.events.set(captainId, [
      {
        type: "item/completed",
        seq: 33,
        createdAt: 21_000,
        data: { item: { type: "agentMessage", text: "Ship ask a1 is ready for review." } },
      },
    ]);
    await host.harness.behavior.emitThreadEvent("thread.idle", {
      thread: { id: captainId, parentThreadId: null },
    } as never);

    const upgraded = (await host.callRpc("shipReview", {
      captainId,
      askId: "a1",
    })) as ShipReviewResult;
    expect(upgraded.links?.review).toEqual({
      kind: "message",
      threadId: captainId,
      seq: 33,
    });
  });

  test("falls back to GitHub URL when Source Control is unavailable and returns review: null when neither message nor Final report exists", async () => {
    const host = await captainHost({ shipData: makeProvider() });
    const captainId = await newCaptain(host);
    writeRepoDoc(host, captainId, "smsunarto/bb-plugins");

    const task = host.addTask("BBPLUGINS-12", {
      title: "Direct ship without report",
      description: "Target branch: main\nRemote: direct ship",
    });
    const impl = host.addThread({
      id: "thr_impl12",
      parentThreadId: captainId,
      environmentBranchName: "scott/no-sc",
    });
    host.attach(task.id, impl.id, "Implement");
    // sourceControl.call stays null (plugin not loaded).

    const verdict = await host.harness.behavior.runCli(
      ["verdict", "BBPLUGINS-12", "review", "passed", "--head", HEAD, "--ship", "--json"],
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
        href: githubCompareUrl("smsunarto/bb-plugins", "main", HEAD),
        label: "scott/no-sc",
      },
      review: null,
    });
  });

  test("ask link refuses invalid sequence numbers and calls from another crew thread", async () => {
    const host = await captainHost({ shipData: makeProvider() });
    const captainId = await newCaptain(host);
    writeRepoDoc(host, captainId, "smsunarto/bb-plugins");
    const task = host.addTask("BBPLUGINS-13", {
      title: "Auth test",
      description: "Target branch: main\nRemote: direct ship",
    });
    const impl = host.addThread({
      id: "thr_impl13",
      parentThreadId: captainId,
      environmentBranchName: "scott/auth",
    });
    host.attach(task.id, impl.id, "Implement");
    await host.harness.behavior.runCli(
      ["verdict", "BBPLUGINS-13", "review", "passed", "--head", HEAD, "--ship", "--json"],
      { threadId: captainId },
    );

    const badSeq = await host.harness.behavior.runCli(
      ["ask", "link", "a1", "--message", "-3", "--json"],
      { threadId: captainId },
    );
    expect(badSeq.exitCode).not.toBe(0);

    const wrongThread = await host.harness.behavior.runCli(
      ["ask", "link", "a1", "--message", "10", "--json"],
      { threadId: impl.id },
    );
    expect(wrongThread.exitCode).not.toBe(0);
  });
});
