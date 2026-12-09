/**
 * Phase 5: the linked-issue card's server reads (rpc.ts). `linkedIssue`
 * answers from bb's session rows with no Linear call; `issueState` reads
 * Linear, reuses the answer for a minute, keeps the last state (stale) when a
 * read fails, and never spends the rate gate's reserve. A session that links
 * a thread marks the thread's reads stale.
 */
import { afterEach, describe, expect, test } from "vitest";
import { STATE_TTL_MS } from "../src/server/rpc.ts";
import {
  agentLinear,
  type Started,
  startPlugin,
  threadWorld,
  turnEvents,
} from "./session-fixtures.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function start(options: Parameters<typeof startPlugin>[0] = {}): Promise<Started> {
  const started = await startPlugin(options);
  cleanups.push(started.stop);
  return started;
}

const rpc = (started: Started, method: string, input: unknown) =>
  started.loaded.harness.behavior.callRpc(method, input);

describe("linked-issue card reads", () => {
  test("a thread without a session has no issue, and Linear is never asked", async () => {
    const linear = agentLinear();
    const started = await start({ linear, services: false });
    expect(await rpc(started, "linkedIssue", { threadId: "thr_x" })).toBeNull();
    expect(await rpc(started, "issueState", { threadId: "thr_x" })).toEqual({
      state: null,
      stale: false,
      error: null,
    });
    expect(linear.ops).toHaveLength(0);
  });

  test("a linked thread reads its issue from bb and its state from Linear, cached, stale on failure", async () => {
    const world = threadWorld();
    world.events.set("thr_bb", turnEvents(1, [], "old"));
    const clock = { now: Date.UTC(2026, 11, 8, 12) };
    const linear = agentLinear();
    const started = await start({ world, linear, clock, services: false });
    const invalidated = started.loaded.harness.inspection.experimental_rpcInvalidations;
    const out = await started.loaded.harness.behavior.runCli([
      "session",
      "start",
      "ENG-42",
      "--thread",
      "thr_bb",
    ]);
    expect(out.exitCode).toBe(0);
    // The link marks the thread's card reads stale.
    expect(invalidated).toContainEqual(["linked:thr_bb"]);
    const before = linear.ops.length;
    expect(await rpc(started, "linkedIssue", { threadId: "thr_bb" })).toEqual({
      identifier: "ENG-42",
      title: "Fix login redirect",
      url: "https://linear.app/org-1/issue/ENG-42",
    });
    expect(linear.ops).toHaveLength(before);
    expect(await rpc(started, "issueState", { threadId: "thr_bb" })).toEqual({
      state: { name: "Backlog", type: "backlog", color: "#bec2c8" },
      stale: false,
      error: null,
    });
    await rpc(started, "issueState", { threadId: "thr_bb" });
    expect(linear.opsNamed("IssueState")).toHaveLength(1);
    // After a minute it reads again; a failure keeps the last state, marked stale.
    clock.now += STATE_TTL_MS + 1;
    linear.fail.IssueState = [{ status: 503 }];
    expect(await rpc(started, "issueState", { threadId: "thr_bb" })).toMatchObject({
      state: { name: "Backlog" },
      stale: true,
      error: expect.stringMatching(/Linear refused the request/),
    });
  });

  test("the state read never spends the reserve kept for exactly-once writes", async () => {
    const linear = agentLinear();
    const clock = { now: Date.UTC(2026, 11, 8, 12) };
    const started = await start({ linear, clock, services: false });
    started.loaded.store.insertOutboundSession(
      { sessionId: "sess-1", sessionUrl: null },
      {
        threadId: "thr_1",
        organizationId: "org-1",
        issueId: "issue-1",
        issueIdentifier: "ENG-42",
        issueTitle: "Fix login redirect",
        teamKey: "ENG",
        projectId: "proj_1",
        environmentId: null,
        threadUrl: null,
        cursorSeq: 0,
        createdAt: clock.now,
      },
      clock.now,
    );
    // 20 tool reads leave the 10 reserved tokens; the card's read is refused.
    for (let i = 0; i < 20; i += 1) {
      await started.loaded.harness.behavior.callAgentTool(
        "linear_get_issue",
        { issue: "ENG-42" },
        { threadId: "thr_other", projectId: "proj_1" },
      );
    }
    expect(await rpc(started, "issueState", { threadId: "thr_1" })).toMatchObject({
      state: null,
      error: expect.stringMatching(/rate budget/),
    });
    expect(linear.opsNamed("IssueState")).toHaveLength(0);
  });

  test("an issue key or workspace key that would make an odd URL shows no card", async () => {
    const started = await start({ services: false });
    started.loaded.bb.storage
      .database()
      .prepare(`UPDATE installations SET organization_url_key = 'evil.com/x'`)
      .run();
    started.loaded.store.insertOutboundSession(
      { sessionId: "sess-1", sessionUrl: null },
      {
        threadId: "thr_1",
        organizationId: "org-1",
        issueId: "issue-1",
        issueIdentifier: "ENG-42",
        issueTitle: null,
        teamKey: "ENG",
        projectId: "proj_1",
        environmentId: null,
        threadUrl: null,
        cursorSeq: 0,
        createdAt: 0,
      },
      0,
    );
    expect(await rpc(started, "linkedIssue", { threadId: "thr_1" })).toBeNull();
  });
});
