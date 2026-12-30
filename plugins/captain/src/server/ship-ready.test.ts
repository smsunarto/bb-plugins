// These tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: async () => ({ classified: undefined, commit: async () => {} }),
}));
import { describe, expect, test, vi } from "vite-plus/test";
import type { ShipDataProvider } from "./ship-data.ts";
import type { ShipReviewResult } from "../contract/ship.ts";
import type { ShipReadyResult } from "./ship-ready.ts";
import {
  captainSession,
  expectCliOk,
  makeShipProvider,
  PLUGIN_CALLER,
  seedCrewRole,
  seedIssueThread,
  writeDrive,
} from "../../test/test-host.ts";

const KEYS = ["BBP-1", "BBP-2", "BBP-3"] as const;
const HEADS: Record<string, string> = Object.fromEntries(
  KEYS.map((key, index) => [key, String(index + 1).repeat(40)]),
);
const branchOf = (key: string) => `scott/${key.toLowerCase()}`;
const headOfBranch = (branch: string) =>
  HEADS[KEYS.find((key) => branchOf(key) === branch) ?? ""] ?? "b".repeat(40);
const checks = (status: "passed" | "failed" | "pending" | "unavailable") => ({
  status,
  passed: status === "passed" ? 2 : 1,
  pending: 0,
  failed: status === "passed" ? 0 : 1,
  total: 2,
  items: [],
});

/** Three direct ships, each reviewed at its branch's head and open as a1, a2 and a3. */
async function threeShips(provider: Partial<ShipDataProvider> = {}) {
  const s = await captainSession({
    shipData: makeShipProvider({
      readChecks: async () => checks("passed"),
      readBranchHead: async (_repo, branch) => headOfBranch(branch),
      ...provider,
    }),
  });
  writeDrive(s.host, s.captainId, "repos/BBP.md", "Repo: smsunarto/bb-plugins\n");
  for (const key of KEYS) {
    const task = s.host.addTask(key, { description: "Target branch: main\nRemote: direct ship" });
    const thread = s.host.addThread({
      id: `thr_${key}`,
      parentThreadId: s.captainId,
      environmentBranchName: branchOf(key),
    });
    s.host.attach(task.id, thread.id, "Implement");
    seedIssueThread(s.host.server.store, s.captainId, {
      threadId: thread.id,
      taskId: task.id,
      taskKey: key,
    });
    seedCrewRole(s.host.server.store, s.captainId, { threadId: thread.id });
    expectCliOk(await s.as(["verdict", key, "review", "passed", "--head", HEADS[key]!, "--ship"]));
  }
  const press = async (askIds: string[], seen?: string) =>
    (
      await s.rpc<{ results: ShipReadyResult[] }>("shipReady", {
        captainId: s.captainId,
        askIds,
        ...(seen !== undefined && { seen }),
      })
    ).results.map(({ askId, state, reason, over }) => ({
      askId,
      state,
      reason,
      over,
    }));
  const ship = (...askIds: string[]) => press(askIds);
  return {
    ...s,
    ship,
    press,
    answerOf: (id: string) => s.host.server.store.ask(id)?.answer ?? null,
  };
}

const answered = (askId: string) => ({ askId, state: "answered", reason: null });
const stopped = (askId: string, reason: string) => ({ askId, state: "stopped", reason });
const over = (askId: string, reason: string) => ({ ...stopped(askId, reason), over: true });

describe("shipReady", () => {
  test("answers Ship on every change that still passes, in the order asked", async () => {
    const s = await threeShips();
    expect(await s.ship("a2", "a1", "a3")).toEqual(["a2", "a1", "a3"].map(answered));
    expect(["a1", "a2", "a3"].map(s.answerOf)).toEqual(["Ship", "Ship", "Ship"]);
  });

  test("leaves out a change whose checks failed since the page read it, and ships the rest", async () => {
    let failing = false;
    const s = await threeShips({
      readChecks: async (_repo, head) =>
        checks(failing && head === HEADS["BBP-2"] ? "failed" : "passed"),
    });
    // The banner has read it as passed: the answer must not come from that read.
    await s.rpc("shipReview", { captainId: s.captainId, askId: "a2" });
    failing = true;
    expect(await s.ship("a1", "a2")).toEqual([answered("a1"), stopped("a2", "1 check failed")]);
    expect(["a1", "a2"].map(s.answerOf)).toEqual(["Ship", null]);
  });

  test("leaves out a change with a commit after its review", async () => {
    let moved = false;
    const s = await threeShips({
      readBranchHead: async (_repo, branch) =>
        moved && branch === branchOf("BBP-1") ? "e".repeat(40) : headOfBranch(branch),
    });
    await s.rpc("shipReview", { captainId: s.captainId, askId: "a1" });
    moved = true;
    expect(await s.ship("a1")).toEqual([over("a1", "New commit")]);
    expect(s.answerOf("a1")).toBeNull();
  });

  test("leaves out a change whose task has a blocker", async () => {
    const s = await threeShips();
    expectCliOk(await s.as(["post", "Wait for the host", "--kind", "blocker", "--task", "BBP-1"]));
    expect(await s.ship("a1", "a3")).toEqual([stopped("a1", "Blocker"), answered("a3")]);
  });

  type Status = Parameters<typeof checks>[0];
  test.each<[string, Status, string]>([
    ["failed checks", "failed", "1 check failed"],
    ["running checks", "pending", "Checks running"],
    ["unreadable checks", "unavailable", "Checks not read"],
  ])("ships %s only with just that reason, which the user had read", async (_, status, reason) => {
    const s = await threeShips({ readChecks: async () => checks(status) });
    for (const seen of [undefined, "", "Blocker", `${reason} `])
      expect(await s.press(["a1"], seen)).toEqual([stopped("a1", reason)]);
    expect(s.answerOf("a1")).toBeNull();
    expect(await s.press(["a1"], reason)).toEqual([answered("a1")]);
    expect(s.answerOf("a1")).toBe("Ship");
  });

  test("takes no longer a reason than it gives", async () => {
    const s = await threeShips();
    await expect(s.press(["a1"], "x".repeat(65))).rejects.toThrow();
    expect(s.answerOf("a1")).toBeNull();
    expect(await s.press(["a1"], "x".repeat(64))).toEqual([answered("a1")]);
  });

  test("a reason the user had read is no word on what came after it", async () => {
    let status: Status = "pending";
    const s = await threeShips({ readChecks: async () => checks(status) });
    expect(await s.ship("a1")).toEqual([stopped("a1", "Checks running")]);
    status = "failed";
    expect(await s.press(["a1"], "Checks running")).toEqual([stopped("a1", "1 check failed")]);
    status = "passed";
    // Nothing speaks against it any more.
    expect(await s.press(["a1"], "Checks running")).toEqual([answered("a1")]);
  });

  test("ships past a blocker the user had read, and past none for others beside it", async () => {
    const s = await threeShips();
    expectCliOk(await s.as(["post", "Wait for the host", "--kind", "blocker", "--task", "BBP-1"]));
    expect(await s.press(["a1", "a3"], "Blocker")).toEqual([
      stopped("a1", "Blocker"),
      answered("a3"),
    ]);
    expect(await s.press(["a1"], "Blocker")).toEqual([answered("a1")]);
  });

  test.each(["passed", "failed"] as const)(
    "never ships a change with a commit after its review, whatever was read (checks %s, a blocker)",
    async (status) => {
      const s = await threeShips({
        readChecks: async () => checks(status),
        readBranchHead: async () => "e".repeat(40),
      });
      expectCliOk(await s.as(["post", "Wait", "--kind", "blocker", "--task", "BBP-1"]));
      for (const seen of ["New commit", "Blocker", "1 check failed", undefined])
        expect(await s.press(["a1"], seen)).toEqual([over("a1", "New commit")]);
      expect(s.answerOf("a1")).toBeNull();
    },
  );

  test("Remind me later, pressed while Ship is being checked, wins: also in a list", async () => {
    let read = () => {};
    const reading = new Promise<void>((done) => (read = done));
    let asked = false;
    const s = await threeShips({
      readChecks: async () => {
        if (asked) await reading;
        return checks("passed");
      },
    });
    asked = true;
    const pressed = s.ship("a1", "a2", "a3");
    await s.rpc("defer", { captainId: s.captainId, key: "ask:a2", action: "later" });
    read();
    expect(await pressed).toEqual([
      answered("a1"),
      stopped("a2", "Put off until later"),
      answered("a3"),
    ]);
    expect(s.answerOf("a2")).toBeNull();
  });

  test("Request changes, sent while Ship is being checked, wins with its words", async () => {
    let read = () => {};
    const reading = new Promise<void>((done) => (read = done));
    let asked = false;
    const s = await threeShips({
      readChecks: async () => {
        if (asked) await reading;
        return checks("passed");
      },
    });
    asked = true;
    const pressed = s.ship("a1");
    await s.rpc("resolveAsk", { askId: "a1", answer: "Request changes", feedback: "Rename it" });
    read();
    expect(await pressed).toEqual([stopped("a1", "Already answered")]);
    expect(s.host.server.store.ask("a1")).toMatchObject({
      answer: "Request changes",
      feedback: "Rename it",
    });
  });

  test("says when it read a change, as the review it leaves for the page does", async () => {
    const s = await threeShips({ readChecks: async () => checks("failed") });
    const { results } = await s.rpc<{ results: ShipReadyResult[] }>("shipReady", {
      captainId: s.captainId,
      askIds: ["a1"],
    });
    const review = await s.rpc<ShipReviewResult>("shipReview", {
      captainId: s.captainId,
      askId: "a1",
    });
    expect(results[0]!.at).toBe(review.readAt!);
  });

  test("the same click sent twice answers once, and never overrides Request changes", async () => {
    const s = await threeShips();
    await s.rpc("resolveAsk", { askId: "a2", answer: "Request changes", feedback: "Rename it" });
    expect(await s.ship("a1", "a1")).toEqual([answered("a1")]);
    expect(await s.ship("a1", "a2", "a9")).toEqual([
      answered("a1"),
      stopped("a2", "Already answered"),
      stopped("a9", "No longer waiting"),
    ]);
    expect(s.answerOf("a2")).toBe("Request changes");
  });

  test("only the user ships", async () => {
    const s = await threeShips();
    await expect(
      s.host.callRpc("shipReady", { captainId: s.captainId, askIds: ["a1"] }, PLUGIN_CALLER),
    ).rejects.toThrow(/only the user ships a change/u);
    expect(s.answerOf("a1")).toBeNull();
  });
});
