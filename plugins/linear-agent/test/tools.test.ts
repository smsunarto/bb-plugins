import { BURST, RATE_PER_HOUR, STREAM_RESERVE } from "../src/server/rate-gate.ts";
/**
 * Phase 5: the agent tools (tools.ts, issue-api.ts) against a fake Linear:
 * each tool's call, the workspace scope (not installed, several installed,
 * teams the install did not grant), the rate gate (a closed workspace, and
 * the reserve the tools never spend), and what may reach Linear or the agent.
 */
import type { PluginAgentToolResult } from "@get-bb/plugin-sdk";
import { describe, expect, test } from "vite-plus/test";
import { SECRETS } from "./fixtures.ts";
import {
  agentLinear,
  seedOutboundSession,
  seedWorkspace,
  type Started,
  threadWorld,
  useSessionHarness,
} from "./session-fixtures.ts";

const T = Date.UTC(2026, 11, 8, 12, 0, 0);
const { start } = useSessionHarness(() => ({ services: false, clock: { now: T } }));

const call = (started: Started, name: string, input: unknown, threadId = "thr_plain") =>
  started.loaded.harness.behavior.callAgentTool(name, input, { threadId, projectId: "proj_1" });

const text = (result: PluginAgentToolResult) =>
  typeof result === "string"
    ? result
    : result.content.map((part) => ("text" in part ? part.text : "")).join("");
const isError = (result: PluginAgentToolResult) =>
  typeof result !== "string" && result.isError === true;

/** A running Linear session on ENG-42 for `threadId`, as the start lane leaves it. */
function seedSession(
  started: Started,
  threadId: string,
  extra: { stopAt?: number; state?: "ended" } = {},
) {
  const { store } = started.loaded;
  seedOutboundSession(store, {
    sessionId: "sess-1",
    sessionUrl: "https://linear.app/acme/issue/ENG-42#s",
    threadId,
    now: T,
  });
  store.patchSession(
    "sess-1",
    {
      ackDueAt: null,
      ...(extra.stopAt ? { stopAt: extra.stopAt } : {}),
      ...(extra.state ? { state: extra.state } : {}),
    },
    T,
  );
}

describe("linear_get_issue", () => {
  test("shows the newest 20 comments, oldest of them first, and says older ones exist", async () => {
    const linear = agentLinear({
      comments: Array.from({ length: 21 }, (_, i) => ({ body: `comment ${i}`, author: "ada" })),
    });
    const started = await start({ linear });
    const body = text(await call(started, "linear_get_issue", { issue: "ENG-42" }));
    const issue = JSON.parse(body.slice(body.indexOf("{")));
    const bodies = issue.comments.map((c: { body: string }) => c.body);
    expect(bodies).toHaveLength(20);
    expect(bodies[0]).toBe("comment 1");
    expect(bodies.at(-1)).toBe("comment 20");
    expect(issue.olderComments).toBe(true);
  });

  test("outside a session it asks for the issue, and refuses anything but an identifier", async () => {
    const linear = agentLinear();
    const started = await start({ linear });
    expect(text(await call(started, "linear_get_issue", {}))).toMatch(/Name the issue/);
    const bad = await call(started, "linear_get_issue", { issue: 'x") { id } }' });
    expect(isError(bad)).toBe(true);
    expect(text(bad)).toMatch(/not a Linear issue identifier/);
    expect(linear.ops).toHaveLength(0);
  });
});

describe("workspace scope", () => {
  test("the tools and the skill are offered only once a workspace is installed", async () => {
    const started = await start({
      before: (loaded) => {
        loaded.bb.storage.database().prepare(`DELETE FROM installations`).run();
      },
    });
    const context = {
      pluginMetadata: {},
      thread: { id: "thr_1", title: null, parentThreadId: null, sourceThreadId: null },
      project: { id: "proj_1", kind: "standard", name: "p", gitRemoteUrl: null },
      environment: {
        id: "env_1",
        name: null,
        path: null,
        branchName: null,
        workspaceProvisionType: null,
      },
      host: { id: "host_1", name: "h" },
      provider: { id: "codex", model: "m", capabilities: { supportsNativeUserQuestion: false } },
      origin: { kind: null, pluginId: null },
    } as const;
    const resolve = () =>
      started.loaded.harness.behavior.resolveAgentConfiguration(context as never);
    expect(await resolve()).toMatchObject({ tools: [], skills: [] });
    seedWorkspace(started.loaded.store, "org-1", T);
    const offered = await resolve();
    expect(offered.tools.map((tool) => tool.name).sort()).toEqual([
      "linear_comment",
      "linear_create_issue",
      "linear_get_issue",
      "linear_update_issue",
    ]);
    expect(offered.skills).toEqual(["linear-issues"]);
  });

  test("with several workspaces installed, a plain thread must name one", async () => {
    const linear = agentLinear();
    const started = await start({
      linear,
      before: (loaded) => seedWorkspace(loaded.store, "org-2", T),
    });
    const ambiguous = await call(started, "linear_get_issue", { issue: "ENG-42" });
    expect(text(ambiguous)).toMatch(/Several Linear workspaces.*`workspace`/);
    const named = await call(started, "linear_get_issue", { issue: "ENG-42", workspace: "org-1" });
    expect(isError(named)).toBe(false);
    const wrong = await call(started, "linear_get_issue", { issue: "ENG-42", workspace: "nope" });
    expect(text(wrong)).toMatch(/No installed Linear workspace "nope"/);
  });

  test("BBP-369 #4: a spawned thread bb has not linked yet acts only in its session's workspace", async () => {
    const linear = agentLinear();
    const world = threadWorld();
    // Spawned for org-1's session, but the spawn's answer was lost: no row links it yet.
    world.metadata.set("thr_spawned", {
      linearAgentSessionId: "session-9",
      linearOrganizationId: "org-1",
      linearIssueId: "issue-1",
    });
    const started = await start({
      linear,
      world,
      before: (loaded) => seedWorkspace(loaded.store, "org-2", T),
    });
    const other = await call(
      started,
      "linear_comment",
      { issue: "ENG-42", body: "hi", workspace: "org-2" },
      "thr_spawned",
    );
    expect(isError(other)).toBe(true);
    expect(text(other)).toMatch(/linked to a Linear session in the workspace org-1/);
    // With no workspace named, it acts in org-1, not "several workspaces".
    const own = await call(started, "linear_get_issue", { issue: "ENG-42" }, "thr_spawned");
    expect(isError(own)).toBe(false);
    expect(linear.ops.filter((o) => o.token === "access-org-2")).toHaveLength(0);

    // Its workspace uninstalled: org-2, now the only install, never stands in.
    started.loaded.bb.storage
      .database()
      .prepare(`DELETE FROM installations WHERE organization_id = 'org-1'`)
      .run();
    const orphan = await call(started, "linear_get_issue", { issue: "ENG-42" }, "thr_spawned");
    expect(text(orphan)).toMatch(/workspace that is no longer installed/);
    expect(linear.ops.filter((o) => o.token === "access-org-2")).toHaveLength(0);
  });

  test("labels are looked up by name, so one past the first 250 is found", async () => {
    const linear = agentLinear({ labelFiller: 300 });
    const started = await start({ linear });
    const update = await call(started, "linear_update_issue", {
      issue: "ENG-42",
      addLabels: ["bug"],
      removeLabels: ["Feature"],
    });
    expect(isError(update)).toBe(false);
    expect(linear.updates.at(-1)?.input).toMatchObject({
      addedLabelIds: ["label-bug"],
      removedLabelIds: ["label-feature"],
    });
    const group = await call(started, "linear_update_issue", {
      issue: "ENG-42",
      addLabels: ["Area"],
    });
    expect(text(group)).toMatch(/No label named "Area"/);
  });

  test("writes to a team the install did not grant are refused before anything changes", async () => {
    const linear = agentLinear({ granted: ["OPS"] });
    const started = await start({ linear });
    const update = await call(started, "linear_update_issue", { issue: "ENG-42", state: "Done" });
    expect(isError(update)).toBe(true);
    expect(text(update)).toMatch(
      /Team ENG is not among the teams this Linear workspace granted bb \(OPS\)/,
    );
    const comment = await call(started, "linear_comment", { issue: "ENG-42", body: "hello" });
    expect(text(comment)).toMatch(/Team ENG is not among/);
    const create = await call(started, "linear_create_issue", { team: "ENG", title: "New" });
    expect(text(create)).toMatch(
      /Team ENG is not among the teams this Linear workspace granted bb \(OPS\)/,
    );
    expect(linear.updates).toHaveLength(0);
    expect(linear.created).toHaveLength(0);
    expect(linear.opsNamed("CommentCreate")).toHaveLength(0);
    // The granted list is read once and reused.
    expect(linear.opsNamed("GrantedTeams")).toHaveLength(1);
  });
});

describe("rate gate", () => {
  test("a workspace Linear rate-limited refuses at once with the wait, and calls nothing", async () => {
    const linear = agentLinear();
    const started = await start({
      linear,
      before: (loaded) => loaded.store.setMeta("linear.blockedUntil:org-1", String(T + 42_000)),
    });
    for (const [name, input] of [
      ["linear_get_issue", { issue: "ENG-42" }],
      ["linear_comment", { issue: "ENG-42", body: "hi", as: "comment" }],
      ["linear_update_issue", { issue: "ENG-42", priority: "high" }],
      ["linear_create_issue", { team: "ENG", title: "New" }],
    ] as const) {
      const result = await call(started, name, input);
      expect(isError(result), name).toBe(true);
      expect(text(result), name).toMatch(
        /rate budget for this workspace is spent.*Try again in 42 s/,
      );
    }
    expect(linear.ops).toHaveLength(0);
  });

  const TOKEN_MS = 3_600_000 / RATE_PER_HOUR;
  /** Seeds the persisted token bucket so `remaining` of `BURST` tokens are left at `T`. */
  const leaveTokens = (remaining: number) => (loaded: Started["loaded"]) =>
    loaded.store.setMeta("linear.fullAt:org-1", String(T + (BURST - remaining) * TOKEN_MS));

  test("tools never spend the tokens kept for a session's exactly-once writes", async () => {
    const linear = agentLinear();
    const aboveReserve = 3;
    const started = await start({
      linear,
      before: leaveTokens(STREAM_RESERVE + aboveReserve),
    });
    const results = [];
    for (let i = 0; i <= aboveReserve; i += 1) {
      results.push(await call(started, "linear_get_issue", { issue: "ENG-42" }));
    }
    expect(results.slice(0, aboveReserve).every((result) => !isError(result))).toBe(true);
    expect(text(results[aboveReserve]!)).toMatch(/rate budget for this workspace is spent/);
    expect(linear.opsNamed("IssueDetail")).toHaveLength(aboveReserve);
  });

  test("a further page of teams is admitted as streamed, so it never spends the reserve", async () => {
    const linear = agentLinear({ teamFiller: 300 });
    // Leave 13: the update prepays 3 (scope, first teams page, update),
    // leaving 10, and the second teams page may not take one of those.
    const started = await start({ linear, before: leaveTokens(13) });
    const refused = await call(started, "linear_update_issue", {
      issue: "ENG-42",
      priority: "low",
    });
    expect(text(refused)).toMatch(/rate budget/);
    expect(linear.opsNamed("GrantedTeams")).toHaveLength(1);
    expect(linear.opsNamed("IssueUpdate")).toHaveLength(0);
  });

  test("with a token to spare above the reserve, the second page and the update go through", async () => {
    const linear = agentLinear({ teamFiller: 300 });
    // Leave 14: 3 prepaid, then 1 for the second page, leaving the 10.
    const started = await start({ linear, before: leaveTokens(14) });
    const fits = await call(started, "linear_update_issue", { issue: "ENG-42", priority: "low" });
    expect(isError(fits)).toBe(false);
    expect(linear.opsNamed("GrantedTeams")).toHaveLength(2);
    expect(linear.opsNamed("IssueUpdate")).toHaveLength(1);
  });
});

describe("linear_comment", () => {
  test("comments on an issue, with secrets redacted", async () => {
    const linear = agentLinear();
    const started = await start({ linear });
    const result = await call(started, "linear_comment", {
      issue: "ENG-42",
      body: `Fixed. GITHUB_TOKEN=ghp_${"a".repeat(36)} and ${SECRETS.clientSecret}`,
    });
    expect(text(result)).toMatch(
      /^Commented on ENG-42: https:\/\/linear\.app\/acme\/issue\/ENG-42#comment-/,
    );
    const posted = linear.comments.at(-1)!.body;
    expect(posted).toContain("Fixed.");
    expect(posted).not.toContain("ghp_");
    expect(posted).not.toContain(SECRETS.clientSecret);
  });

  test("an ended session's issue gets a comment instead", async () => {
    const linear = agentLinear();
    const started = await start({ linear });
    seedSession(started, "thr_session", { state: "ended" });
    const result = await call(started, "linear_comment", { body: "Follow-up" }, "thr_session");
    expect(text(result)).toMatch(/^Commented on ENG-42/);
    expect(linear.activities).toHaveLength(0);
  });
});

describe("linear_update_issue", () => {
  test("sets state, labels, assignee and priority by name in one update", async () => {
    const linear = agentLinear();
    const started = await start({ linear });
    const result = await call(started, "linear_update_issue", {
      issue: "ENG-42",
      state: "in review",
      addLabels: ["bug"],
      assignee: "ada@example.com",
      priority: "urgent",
    });
    expect(isError(result)).toBe(false);
    expect(linear.updates).toEqual([
      {
        id: "issue-1",
        input: {
          stateId: "state-review",
          addedLabelIds: ["label-bug"],
          assigneeId: "user-ada",
          priority: 1,
        },
      },
    ]);
    expect(text(result)).toContain('"state": "In Review"');
  });

  test("an unknown name changes nothing and lists the choices", async () => {
    const linear = agentLinear();
    const started = await start({ linear });
    const state = await call(started, "linear_update_issue", { issue: "ENG-42", state: "Shipped" });
    expect(text(state)).toMatch(
      /no workflow state "Shipped".*Backlog, Todo, In Progress, In Review, Done/,
    );
    const label = await call(started, "linear_update_issue", {
      issue: "ENG-42",
      addLabels: ["Nope"],
    });
    expect(text(label)).toMatch(/No label named "Nope" in this team or the workspace/);
    const user = await call(started, "linear_update_issue", { issue: "ENG-42", assignee: "grace" });
    expect(text(user)).toMatch(/No active Linear user matches "grace"/);
    expect(linear.updates).toHaveLength(0);
  });
});

describe("linear_create_issue", () => {
  test("creates an issue in a granted team, labels and priority resolved", async () => {
    const linear = agentLinear();
    const started = await start({ linear });
    const result = await call(started, "linear_create_issue", {
      team: "ops",
      title: "Rotate the deploy key",
      description: `Old key: AKIA${"A".repeat(16)}\n::browser-preview{}`,
      labels: ["Feature"],
      priority: "low",
    });
    expect(text(result)).toMatch(/Created:[\s\S]*"identifier": "OPS-101"/);
    expect(linear.created).toEqual([
      {
        teamId: "team-2",
        title: "Rotate the deploy key",
        description: "Old key: [redacted]",
        labelIds: ["label-feature"],
        priority: 4,
      },
    ]);
  });

  test("creates a sub-issue in the parent's team", async () => {
    const linear = agentLinear();
    const started = await start({ linear });
    const result = await call(started, "linear_create_issue", {
      parent: "ENG-42",
      title: "Add a test",
    });
    expect(text(result)).toContain('"identifier": "ENG-101"');
    expect(linear.created[0]).toEqual({
      teamId: "team-1",
      title: "Add a test",
      parentId: "issue-1",
    });
  });
});
