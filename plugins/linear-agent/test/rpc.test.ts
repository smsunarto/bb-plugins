/**
 * Phase 5: the linked-issue card's server reads (rpc.ts). `linkedIssue`
 * answers from bb's session rows with no Linear call; `issueState` reads
 * Linear, reuses the answer for a minute, keeps the last state (stale) when a
 * read fails, and never spends the rate gate's reserve. A session that links
 * a thread marks the thread's reads stale.
 */
import { describe, expect, test } from "vite-plus/test";
import { STATE_TTL_MS } from "../src/server/rpc.ts";
import { SECRETS } from "./fixtures.ts";
import {
  agentLinear,
  seedOutboundSession,
  type Started,
  threadWorld,
  turnEvents,
  useSessionHarness,
  waitFor,
} from "./session-fixtures.ts";

const { start } = useSessionHarness();

const rpc = (started: Started, method: string, input: unknown) =>
  started.loaded.harness.behavior.callRpc(method, input);

/** A session on ENG-42 (issue-1) linked to `threadId`. */
function link(
  started: Started,
  sessionId: string,
  threadId: string,
  now: number,
  issueTitle?: string | null,
) {
  seedOutboundSession(started.loaded.store, { sessionId, threadId, now, issueTitle });
}

describe("linked-issue card reads", () => {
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

  test("a read in flight when the issue changes is not cached, and a failed read is retried", async () => {
    const linear = agentLinear();
    const clock = { now: Date.UTC(2026, 11, 8, 12) };
    const started = await start({ linear, clock, services: false });
    link(started, "sess-1", "thr_1", clock.now);
    let release: () => void = () => {};
    linear.fail.IssueState = [{ hold: new Promise<void>((resolve) => (release = resolve)) }];
    const inFlight = rpc(started, "issueState", { threadId: "thr_1" });
    await waitFor(
      () => linear.opsNamed("IssueState").length,
      (n) => n === 1,
    );
    await started.loaded.harness.behavior.callAgentTool(
      "linear_update_issue",
      { issue: "ENG-42", state: "Done" },
      { threadId: "thr_plain", projectId: "proj_1" },
    );
    release();
    await inFlight;
    await rpc(started, "issueState", { threadId: "thr_1" });
    expect(linear.opsNamed("IssueState")).toHaveLength(2);

    // A failure is not cached: the next read (the card's retry) reaches Linear.
    clock.now += STATE_TTL_MS + 1;
    linear.fail.IssueState = [{ status: 503 }];
    expect(await rpc(started, "issueState", { threadId: "thr_1" })).toMatchObject({
      stale: true,
      error: expect.stringMatching(/Linear refused/),
    });
    expect(await rpc(started, "issueState", { threadId: "thr_1" })).toMatchObject({
      state: { name: "Done" },
      stale: false,
    });
    expect(linear.opsNamed("IssueState")).toHaveLength(4);
  });
});

describe("BBP-369 #15: the card's state name and diagnostic are redacted", () => {
  const SECRET = SECRETS.webhookSecret;
  /** A fake Linear whose IssueState answers are `answers`, in order. */
  function stateLinear(answers: Array<{ status: number; body: unknown }>) {
    const linear = agentLinear();
    const fetch: typeof linear.fetch = async (input, init) => {
      const next =
        typeof init?.body === "string" && init.body.includes("query IssueState")
          ? answers.shift()
          : undefined;
      return next === undefined
        ? linear.fetch(input, init)
        : new Response(JSON.stringify(next.body), {
            status: next.status,
            headers: { "content-type": "application/json" },
          });
    };
    return { ...linear, fetch };
  }
  const stateBody = (name: string) => ({
    data: {
      issue: {
        id: "issue-1",
        identifier: "ENG-42",
        title: "Fix login redirect",
        url: "https://linear.app/acme/issue/ENG-42",
        state: { name, type: "started", color: "#f2c94c" },
      },
    },
  });

  test("a configured secret in the workflow state's name is redacted, fresh and cached", async () => {
    const clock = { now: Date.UTC(2026, 11, 8, 12) };
    const linear = stateLinear([{ status: 200, body: stateBody(`Review ${SECRET}`) }]);
    const started = await start({ linear, clock, services: false });
    link(started, "sess-1", "thr_1", clock.now);
    expect(await rpc(started, "issueState", { threadId: "thr_1" })).toMatchObject({
      state: { name: "Review [redacted]" },
      stale: false,
    });
    const cached = await rpc(started, "issueState", { threadId: "thr_1" });
    expect(cached).toMatchObject({ state: { name: "Review [redacted]" } });
    expect(linear.opsNamed("IssueState")).toHaveLength(0);
  });

  test("a configured secret in a failed read's diagnostic is redacted", async () => {
    const clock = { now: Date.UTC(2026, 11, 8, 12) };
    const linear = stateLinear([
      { status: 400, body: { errors: [{ message: `bad header ${SECRET}` }] } },
    ]);
    const started = await start({ linear, clock, services: false });
    link(started, "sess-1", "thr_1", clock.now);
    const failed = (await rpc(started, "issueState", { threadId: "thr_1" })) as {
      error: string | null;
    };
    expect(failed.error).toContain("bad header [redacted]");
    expect(JSON.stringify(failed)).not.toContain(SECRET);
  });
});
