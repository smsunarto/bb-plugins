// These tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: (await import("../../test/verified-round.ts")).verifiedRound,
}));
import { describe, expect, test, vi } from "vite-plus/test";
import type { ShipDataProvider } from "./forge.ts";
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
  test("leaves out a change whose task has a blocker", async () => {
    const s = await threeShips();
    expectCliOk(await s.as(["post", "Wait for the host", "--kind", "blocker", "--task", "BBP-1"]));
    expect(await s.ship("a1", "a3")).toEqual([stopped("a1", "Blocker"), answered("a3")]);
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

  test("only the user ships", async () => {
    const s = await threeShips();
    await expect(
      s.host.callRpc("shipReady", { captainId: s.captainId, askIds: ["a1"] }, PLUGIN_CALLER),
    ).rejects.toThrow(/only the user ships a change/u);
    expect(s.answerOf("a1")).toBeNull();
  });
});
