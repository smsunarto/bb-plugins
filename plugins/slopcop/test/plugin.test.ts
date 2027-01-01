import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, vi } from "vite-plus/test";
import { createStore, MIGRATIONS } from "../lib/db";
import { coverageCode } from "../lib/coverage";
import type { GhClient, GhComment } from "../lib/gh";
import { buildHeader, buildMarker } from "../lib/marker";
import type { PullRequest, Run, TriggerComment } from "../lib/types";
import plugin, { rpcContract } from "../server";

// GitHub as the watcher and the verifier see it. Replaced for the whole file,
// so a test seeds open PRs and comments instead of shelling out to `gh`.
const github = vi.hoisted(() => ({
  pullRequests: [] as PullRequest[],
  issueNumbers: [] as number[],
  issueComments: [] as GhComment[],
  /** PR conversation comments the watcher scans for review requests. */
  recentIssueComments: [] as TriggerComment[],
  /** How many times live verification has read the issue comments. */
  issueCommentReads: 0,
  /** Reviews submitted through `bb slopcop review`. */
  submittedReviews: [] as { repo: string; number: number; review: unknown }[],
  /** Reviews and inline comments already on the PR. */
  reviews: [] as GhComment[],
  reviewComments: [] as GhComment[],
  /** Live verification waits here first, so a test can hold a run mid-verify. */
  gate: Promise.resolve(),
  /** Single-PR reads wait here, so a test can overlap two of them. */
  pullRequestGate: Promise.resolve(),
  pullRequestReads: 0,
}));

vi.mock("../lib/gh", async () => {
  const { Effect } = await import("effect");
  return {
    createGhClient: (): GhClient => ({
      listOpenPullRequests: () => Effect.sync(() => github.pullRequests),
      getPullRequest: (_repo: string, number: number) =>
        Effect.promise(async () => {
          github.pullRequestReads += 1;
          await github.pullRequestGate;
          const found = github.pullRequests.find((pullRequest) => pullRequest.number === number);
          if (found === undefined) throw new Error("not stubbed");
          return found;
        }),
      listOpenIssueNumbers: () => Effect.sync(() => github.issueNumbers),
      getIssue: () => Effect.die(new Error("not stubbed")),
      listFiles: () => Effect.succeed([]),
      listIssueComments: () =>
        Effect.promise(async () => {
          github.issueCommentReads += 1;
          await github.gate;
          return github.issueComments;
        }),
      listReviewComments: () => Effect.sync(() => github.reviewComments),
      listReviews: () => Effect.sync(() => github.reviews),
      listRecentIssueComments: () => Effect.sync(() => github.recentIssueComments),
      listRecentReviewComments: () => Effect.succeed([]),
      submitReview: (repo: string, number: number, review: unknown) =>
        Effect.sync(() => {
          github.submittedReviews.push({ repo, number, review });
          return { id: "9", state: "APPROVED", url: `https://github.com/${repo}/pull/${number}` };
        }),
      authenticatedLogin: () => Effect.succeed("slopcop-bot"),
    }),
  };
});

/** A run whose review thread is still running. */
function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: "run_1",
    ruleId: "rule_settle",
    ruleName: "settle",
    repo: "example/example",
    targetKind: "pull_request",
    prNumber: 7,
    prTitle: "Settle",
    prAuthor: "dana",
    headSha: "abc123",
    trigger: "manual",
    triggerEventId: null,
    status: "reviewing",
    mode: "shadow",
    detail: null,
    threadId: "thr_1",
    commentCount: 0,
    startedAt: Date.now(),
    finishedAt: null,
    ...overrides,
  };
}

/** A review body attributed by marker to `run_<name>`. */
function review(name: string): string {
  return `${buildHeader("summary", "settle")}\n\nLooks fine.\n\n${buildMarker({
    rule: "settle",
    run: `run_${name}`,
    sha: "abc123",
    kind: "summary",
  })}`;
}

/** An open, ready PR from a trusted author, posted after the rule was saved. */
function makePullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    kind: "pull_request",
    number: 2,
    title: "Add retries",
    body: "",
    createdAt: Date.now(),
    isDraft: false,
    headRefOid: "def456",
    headRefName: "feature/retries",
    baseRefName: "main",
    author: { login: "dana" },
    authorAssociation: "MEMBER",
    labels: [],
    files: [],
    isCrossRepository: false,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

it("indexes existing runs on installs that already migrated lens models at slot 20", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "slopcop" });
  try {
    const db = bb.storage.database();
    bb.storage.migrate(db, [
      ...MIGRATIONS.slice(0, 20),
      "ALTER TABLE rules ADD COLUMN lens_models TEXT",
    ]);
    db.exec(`INSERT INTO rules (id, name, repo, triggers, conditions, created_at, updated_at, lens_models)
      VALUES ('a', 'A', 'test/test', '[]', '[]', 0, 0, '[]')`);
    await plugin(bb);
    expect(db.prepare("SELECT lens_models FROM rules WHERE id = 'a'").get()).toEqual({
      lens_models: "[]",
    });
    const indexes = db.prepare("SELECT name FROM pragma_index_list('runs')").all();
    expect(indexes).toEqual(
      expect.arrayContaining([
        { name: "idx_runs_thread" },
        { name: "idx_runs_reviewing" },
        { name: "idx_runs_started" },
      ]),
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("submits one review with its verdict and inline comments, anchored to the run's PR", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "slopcop" });
  github.submittedReviews = [];
  try {
    await plugin(bb);
    const store = createStore(bb.storage.database() as never);
    store.insertRun(makeRun({ id: "run_live", threadId: "thr_live", mode: "live" }));
    const comments = JSON.stringify([
      { path: "src/a.ts", line: 12, body: "Off by one.", priority: 1, category: "J" },
      {
        path: "src/b.ts",
        line: 9,
        startLine: 4,
        side: "LEFT",
        body: "Removed guard.",
        priority: 0,
        category: "premise",
      },
    ]);
    // Inside a run, an untagged finding is refused before anything posts.
    const untagged = await harness.behavior.runCli(
      [
        "review",
        "--event",
        "comment",
        "--body",
        "Looks good.",
        "--comments",
        JSON.stringify([{ path: "src/a.ts", line: 12, body: "Off by one.", priority: 1 }]),
      ],
      { threadId: "thr_live" },
    );
    expect(untagged.exitCode).not.toBe(0);
    expect(untagged.stderr + untagged.stdout).toContain('needs "priority" (0-2) and "category"');
    expect(github.submittedReviews).toEqual([]);

    const result = await harness.behavior.runCli(
      ["review", "--event", "approve", "--body", "Looks good.", "--comments", comments],
      { threadId: "thr_live" },
    );
    expect(result, result.stderr).toMatchObject({ exitCode: 0 });
    expect(result.stdout).toContain("example/example#7 with 2 inline comment(s)");
    expect(github.submittedReviews).toEqual([
      {
        repo: "example/example",
        number: 7,
        review: {
          event: "APPROVE",
          body: "Looks good.",
          commit_id: "abc123",
          comments: [
            // Inside a run, SlopCop tags and marks each inline comment itself;
            // the priority also travels in the marker for other plugins.
            {
              path: "src/a.ts",
              line: 12,
              body: "`P1` `J · lost behavior`\n\nOff by one.\n\n<!-- slopcop:rule=settle run=run_live sha=abc123 kind=inline priority=1 -->",
            },
            {
              path: "src/b.ts",
              line: 9,
              body: "`P0` `premise`\n\nRemoved guard.\n\n<!-- slopcop:rule=settle run=run_live sha=abc123 kind=inline priority=0 -->",
              side: "LEFT",
              start_line: 4,
              start_side: "LEFT",
            },
          ],
        },
      },
    ]);

    // Outside a review thread, the PR must be named and nothing is pinned.
    const named = await harness.behavior.runCli([
      "review",
      "3",
      "--repo",
      "other/repo",
      "--event",
      "request-changes",
      "--body",
      "Blocking.",
    ]);
    expect(named, named.stderr).toMatchObject({ exitCode: 0 });
    expect(github.submittedReviews[1]).toEqual({
      repo: "other/repo",
      number: 3,
      review: { event: "REQUEST_CHANGES", body: "Blocking.", comments: [] },
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("posts a full review only once every lens has reported", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "slopcop" });
  github.submittedReviews = [];
  try {
    await plugin(bb);
    const { rule } = rpcContract.saveRule.output.parse(
      await harness.behavior.callRpc("saveRule", {
        id: null,
        rule: { name: "settle", repo: "example/example", prompt: "{{fullReview}}", enabled: false },
      }),
    );
    createStore(bb.storage.database() as never).insertRun(
      makeRun({ id: "run_live", ruleId: rule.id, threadId: "thr_live", mode: "live" }),
    );
    const post = (...coverage: string[]) =>
      harness.behavior.runCli(
        ["review", "--event", "comment", "--body", "Findings.", ...coverage],
        { threadId: "thr_live" },
      );
    const early = await post();
    expect(early.exitCode).not.toBe(0);
    expect(early.stderr).toContain("lens_reports.py");
    expect((await post("--coverage", "guess")).exitCode).not.toBe(0);
    expect(github.submittedReviews).toEqual([]);
    expect(await post("--coverage", coverageCode("abc123"))).toMatchObject({ exitCode: 0 });
    expect(github.submittedReviews).toHaveLength(1);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("posts one review per run, however often the agent asks", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "slopcop" });
  github.submittedReviews = [];
  const comment = (run: string, kind: "summary" | "inline" | "reply"): GhComment => ({
    id: `${run}-${kind}`,
    body: `Text\n\n<!-- slopcop:rule=settle run=${run} sha=abc123 kind=${kind} -->`,
    url: `https://github.com/example/example/pull/7#${run}-${kind}`,
    author: "slopcop-bot",
    path: null,
    line: null,
    createdAt: 1,
  });
  const post = () =>
    harness.behavior.runCli(["review", "--event", "comment", "--body", "Findings."], {
      threadId: "thr_live",
    });
  try {
    await plugin(bb);
    createStore(bb.storage.database() as never).insertRun(
      makeRun({ id: "run_live", threadId: "thr_live", mode: "live" }),
    );

    // An earlier run's review and this run's own thread replies do not count.
    github.reviews = [comment("run_old", "summary")];
    github.reviewComments = [comment("run_old", "inline"), comment("run_live", "reply")];
    expect(await post()).toMatchObject({ exitCode: 0 });
    expect(github.submittedReviews).toHaveLength(1);

    github.reviews.push(comment("run_live", "summary"));
    const second = await post();
    expect(second.exitCode).not.toBe(0);
    expect(second.stderr).toContain(
      "run run_live already posted its review: https://github.com/example/example/pull/7#run_live-summary",
    );

    // SlopCop's own inline marker is enough when the summary lost its marker.
    github.reviews.pop();
    github.reviewComments.push(comment("run_live", "inline"));
    expect((await post()).stderr).toContain("#run_live-inline");
    expect(github.submittedReviews).toHaveLength(1);
  } finally {
    github.reviews = [];
    github.reviewComments = [];
    await harness.lifecycle.dispose();
  }
});

it("refuses to post a review from a shadow run or with malformed input", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "slopcop" });
  github.submittedReviews = [];
  try {
    await plugin(bb);
    createStore(bb.storage.database() as never).insertRun(
      makeRun({ id: "run_shadow", threadId: "thr_shadow", mode: "shadow" }),
    );
    const review = (argv: string[], threadId?: string) =>
      harness.behavior.runCli(["review", ...argv], threadId === undefined ? {} : { threadId });

    const shadow = await review(["--event", "comment", "--body", "Hi."], "thr_shadow");
    expect(shadow.exitCode).not.toBe(0);
    expect(shadow.stderr).toContain("shadow run run_shadow");

    const pr = ["5", "--repo", "example/example"];
    expect((await review([...pr, "--event", "lgtm", "--body", "Hi."])).stderr).toContain(
      "unknown --event 'lgtm'",
    );
    expect((await review([...pr, "--event", "comment"])).stderr).toContain("--body is required");
    expect(
      (await review([...pr, "--event", "comment", "--body", "Hi.", "--comments", "[{}]"])).stderr,
    ).toContain("--comments is not an array of {path, line, body} objects at 0.path");
    expect((await review(["--event", "comment", "--body", "Hi."])).stderr).toContain(
      "expected --repo owner/repo",
    );
    // parseInt would read "1e3" as PR 1 and post to the wrong PR.
    expect(
      (await review(["1e3", "--repo", "example/example", "--event", "comment", "--body", "Hi."]))
        .stderr,
    ).toContain("expected a pull request number, got '1e3'");
    expect(github.submittedReviews).toEqual([]);
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("adds, persists, replaces and clears excluded PR authors without dropping other filters", async () => {
  let { bb, harness } = createFakePluginHost({ pluginId: "slopcop" });
  try {
    await plugin(bb);
    const saved = await harness.behavior.callRpc("saveRule", {
      id: null,
      rule: {
        name: "Exclusions",
        repo: "example/example",
        enabled: false,
        conditions: [{ kind: "has_label", labels: ["security"] }],
      },
    });
    const { rule } = rpcContract.saveRule.output.parse(saved);
    const edit = async (...options: string[]) => {
      const result = await harness.behavior.runCli(["rules", "edit", rule.id, ...options]);
      expect(result, result.stderr).toMatchObject({ exitCode: 0 });
    };
    await edit("--exclude-author", "@Dana,DANA,dependabot[bot]");
    ({ harness } = await harness.lifecycle.reload(plugin));
    expect(await harness.behavior.callRpc("listRules", null)).toMatchObject({
      rules: [
        {
          conditions: [
            { kind: "has_label", labels: ["security"] },
            { kind: "exclude_author", logins: ["dana", "dependabot[bot]"] },
          ],
        },
      ],
    });
    await edit("--prompt", "Keep the exclusions.");
    expect(await harness.behavior.callRpc("listRules", null)).toMatchObject({
      rules: [
        {
          conditions: expect.arrayContaining([
            { kind: "exclude_author", logins: ["dana", "dependabot[bot]"] },
          ]),
        },
      ],
    });
    await edit("--exclude-author", "@Other");
    expect(await harness.behavior.callRpc("listRules", null)).toMatchObject({
      rules: [
        {
          conditions: [
            { kind: "has_label", labels: ["security"] },
            { kind: "exclude_author", logins: ["other"] },
          ],
        },
      ],
    });
    await edit("--exclude-author", "");
    expect(await harness.behavior.callRpc("listRules", null)).toMatchObject({
      rules: [
        {
          conditions: [{ kind: "has_label", labels: ["security"] }],
        },
      ],
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("settles cleanly finished review threads and leaves the rest open", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "slopcop",
    sdk: {
      threads: {
        get: ({ threadId }) =>
          makeThreadResponse({
            id: threadId,
            status: threadId === "thr_resumed" ? "active" : "idle",
          }),
        archive: ({ threadId }) => {
          if (threadId === "thr_throws") throw new Error("archive unavailable");
          return { archivedThreadIds: [threadId] };
        },
      },
    },
  });
  try {
    await plugin(bb);
    const store = createStore(bb.storage.database() as never);
    const start = (name: string) =>
      store.insertRun(makeRun({ id: `run_${name}`, threadId: `thr_${name}` }));
    // Settings and the run row are read synchronously or in microtasks, so a
    // recorded outcome also means the settle decision has read the setting.
    const finish = async (name: string, text: string | null) => {
      start(name);
      const thread = makeThreadResponse({ id: `thr_${name}` });
      await (text === null
        ? harness.behavior.emitThreadEvent("thread.failed", { thread, error: "provider error" })
        : harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: text }));
      await vi.waitFor(() => expect(store.getRun(`run_${name}`)?.status).not.toBe("reviewing"));
      return store.getRun(`run_${name}`)?.status;
    };
    const archived = () =>
      harness.sdk
        .callsTo("threads.archive")
        .map(([args]) => (args as { threadId: string }).threadId);

    expect(await finish("ok", review("ok"))).toBe("shadowed");
    await vi.waitFor(() => expect(archived()).toEqual(["thr_ok"]));

    expect(await finish("empty", "")).toBe("no_comment");
    expect(await finish("failed", null)).toBe("failed");
    expect(await finish("drift", review("someone_else"))).toBe("commented_unmarked");
    expect(await finish("resumed", review("resumed"))).toBe("shadowed");
    expect(await finish("throws", review("throws"))).toBe("shadowed");
    await harness.behavior.setSettings({ settleFinishedThreads: false });
    expect(await finish("kept", review("kept"))).toBe("shadowed");
    await harness.behavior.setSettings({ settleFinishedThreads: true });

    // A later clean run proves the earlier settle decisions have all run.
    expect(await finish("control", review("control"))).toBe("shadowed");
    await vi.waitFor(() => expect(archived()).toContain("thr_control"));
    expect(archived()).toEqual(["thr_ok", "thr_throws", "thr_control"]);
    expect(store.getRun("run_throws")?.status).toBe("shadowed");
    expect(harness.inspection.logEntries).toContainEqual({
      level: "warn",
      message: "could not settle review thread thr_throws: archive unavailable",
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("reads only a review thread's newest error events when it fails without detail", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "slopcop",
    settings: { settleFinishedThreads: false },
    sdk: {
      threads: {
        events: {
          list: () => [
            {
              id: "evt_2",
              scope: "thread",
              threadId: "thr_failing",
              seq: 2,
              createdAt: 2,
              type: "provider/error",
              data: { message: "model not found" },
            },
            {
              id: "evt_1",
              scope: "thread",
              threadId: "thr_failing",
              seq: 1,
              createdAt: 1,
              type: "system/error",
              data: { message: "older" },
            },
          ],
        },
      },
    },
  });
  try {
    await plugin(bb);
    const store = createStore(bb.storage.database() as never);
    const listCalls = () => harness.sdk.callsTo("threads.events.list");

    // Not a review thread: no event-log read at all.
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "thr_unrelated" }),
      error: null,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(listCalls()).toHaveLength(0);

    store.insertRun(makeRun({ id: "run_failing", threadId: "thr_failing" }));
    await harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({ id: "thr_failing" }),
      error: null,
    });
    await vi.waitFor(() =>
      expect(store.getRun("run_failing")).toMatchObject({
        status: "failed",
        detail: expect.stringContaining("provider/error: model not found"),
      }),
    );
    expect(listCalls()).toHaveLength(1);
    expect(listCalls()[0]?.[0]).toMatchObject({
      threadId: "thr_failing",
      order: "desc",
      limit: 10,
      types: ["provider/error", "system/error"],
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

it("frees concurrency slots held by review threads that finished while the plugin was down", async () => {
  let { bb, harness } = createFakePluginHost({
    pluginId: "slopcop",
    settings: { maxConcurrentReviews: "2", settleFinishedThreads: false },
  });
  try {
    await plugin(bb);
    await harness.behavior.callRpc("saveRule", {
      id: null,
      rule: {
        name: "cap",
        repo: "example/example",
        request: { projectId: "project-test", providerId: "codex", model: "test-model" },
      },
    });
    const seed = createStore(bb.storage.database() as never);
    for (const [name, prNumber] of [
      ["done", 1],
      ["gone", 2],
      ["busy", 3],
    ] as const) {
      seed.insertRun(makeRun({ id: `run_${name}`, threadId: `thr_${name}`, prNumber }));
    }
    github.pullRequests = [makePullRequest({ number: 4 }), makePullRequest({ number: 5 })];

    // While no plugin was listening, one thread finished, one was deleted and
    // one kept running. No event will ever arrive for any of them.
    ({ bb, harness } = await harness.lifecycle.reload(plugin));
    harness.sdk.stub("threads.get", ({ threadId }: { threadId: string }) => {
      if (threadId === "thr_gone") {
        throw Object.assign(new Error("HTTP 404: Thread not found"), {
          code: "thread_not_found",
          status: 404,
        });
      }
      return makeThreadResponse({
        id: threadId,
        status: threadId === "thr_busy" ? "active" : "idle",
      });
    });
    harness.sdk.stub("threads.output", () => ({ output: review("done") }));
    harness.sdk.stub("threads.spawn", () => ({ id: "thr_new" }));
    const store = createStore(bb.storage.database() as never);

    const service = harness.behavior.runService("watcher");
    await vi.waitFor(() => expect(store.isBootstrapped("example/example")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
    service.controller.abort();
    await service.done;

    expect(store.getRun("run_done")?.status).toBe("shadowed");
    expect(store.getRun("run_gone")).toMatchObject({
      status: "failed",
      detail: expect.stringContaining("no longer exists"),
    });
    expect(store.getRun("run_busy")?.status).toBe("reviewing");
    // Two slots, one still held by the running thread: the first pass
    // dispatches exactly one of the two waiting PRs.
    expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(1);
  } finally {
    github.pullRequests = [];
    await harness.lifecycle.dispose();
  }
});

it("writes only changed PR and issue cursors during a poll", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "slopcop" });
  const repo = "example/example";
  try {
    await plugin(bb);
    await harness.behavior.callRpc("saveRule", {
      id: null,
      rule: { name: "mixed", repo, triggers: ["ready_for_review", "new_issue"] },
    });
    const db = bb.storage.database();
    const store = createStore(db);
    store.markBootstrapped(repo, 1);
    store.markSeen(repo, 1, "same", false, 1);
    store.markSeen(repo, 2, "same", false, 1);
    store.markSeen(repo, 3, "old", true, 1);
    store.markIssueSeen(repo, 4, 1);
    github.pullRequests = [
      makePullRequest({ number: 1, headRefOid: "same" }),
      makePullRequest({ number: 2, headRefOid: "same", isDraft: true }),
      makePullRequest({ number: 3, headRefOid: "new", isDraft: true }),
    ];
    github.issueNumbers = [4, 5];
    const changes = db.prepare<[], { count: number }>("SELECT total_changes() AS count");
    const before = changes.get()!.count;
    const service = harness.behavior.runService("watcher");
    await vi.waitFor(() => expect(store.isIssueBootstrapped(repo)).toBe(true));
    service.controller.abort();
    await service.done;

    expect(store.getSeen(repo, 2)).toEqual({ headSha: "same", wasDraft: true });
    expect(store.getSeen(repo, 3)).toEqual({ headSha: "new", wasDraft: true });
    expect(store.hasSeenIssue(repo, 5)).toBe(true);
    // Two changed draft cursors, one unseen issue and the issue bootstrap marker.
    expect(changes.get()!.count).toBe(before + 4);
    expect(harness.inspection.sdk.callsTo("threads.spawn")).toHaveLength(0);
  } finally {
    github.pullRequests = [];
    github.issueNumbers = [];
    await harness.lifecycle.dispose();
  }
});

it("reads GitHub once more, 4 s later, before believing a live run posted nothing", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "slopcop",
    settings: { settleFinishedThreads: false },
  });
  try {
    await plugin(bb);
    // Only the timer the retry waits on is faked; the scheduler keeps running.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const store = createStore(bb.storage.database() as never);
    /** Finishes a live run whose first read finds nothing and whose retry finds `retry`. */
    const verify = async (name: string, retry: GhComment[]) => {
      store.insertRun(makeRun({ id: `run_${name}`, threadId: `thr_${name}`, mode: "live" }));
      github.issueComments = [];
      github.issueCommentReads = 0;
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: `thr_${name}` }),
        lastAssistantText: "posted",
      });
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(1));
      await vi.advanceTimersByTimeAsync(3_900);
      expect(github.issueCommentReads).toBe(1);
      expect(store.getRun(`run_${name}`)?.status).toBe("reviewing");
      github.issueComments = retry;
      await vi.advanceTimersByTimeAsync(200);
      await vi.waitFor(() => expect(store.getRun(`run_${name}`)?.status).not.toBe("reviewing"));
      // One retry only: nothing reads GitHub again afterwards.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(github.issueCommentReads).toBe(2);
      return store.getRun(`run_${name}`);
    };

    const ownReview = {
      id: "c1",
      body: review("late"),
      url: null,
      author: "slopcop-bot",
      path: null,
      line: null,
      createdAt: Date.now(),
    };
    expect(await verify("late", [ownReview])).toMatchObject({
      status: "commented",
      commentCount: 1,
    });
    expect(await verify("silent", [])).toMatchObject({
      status: "no_comment",
      detail: "the thread finished without posting anything to the PR",
    });
  } finally {
    vi.useRealTimers();
    github.issueComments = [];
    await harness.lifecycle.dispose();
  }
});

describe("Source Control review state", () => {
  const agent = { projectId: "project-test", providerId: "codex", model: "test-model" };

  it("reports none, running, done and failed from the latest run", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "slopcop" });
    try {
      await plugin(bb);
      const saved = await harness.behavior.callRpc("saveRule", {
        id: null,
        rule: { name: "review", repo: "Example/Example", request: agent },
      });
      const { rule } = rpcContract.saveRule.output.parse(saved);
      const store = createStore(bb.storage.database() as never);
      const run = (id: string, prNumber: number, overrides: Partial<Run>) =>
        store.insertRun(
          makeRun({
            id,
            ruleId: rule.id,
            ruleName: "review",
            repo: "Example/Example",
            prNumber,
            ...overrides,
          }),
        );
      run("run_running", 2, { status: "reviewing", threadId: "thr_running" });
      run("run_done_old", 3, { status: "failed", startedAt: 1, finishedAt: 2 });
      run("run_done", 3, { status: "commented", startedAt: 10, finishedAt: Date.UTC(2026, 10, 9) });
      run("run_failed", 4, { status: "failed", startedAt: 10, finishedAt: 20 });
      run("run_skipped", 5, { status: "skipped", startedAt: 10, finishedAt: 10 });
      const finding = {
        runId: "run_done",
        githubId: "c",
        kind: "inline" as const,
        path: "src/a.ts",
        line: 1,
        url: null,
        bodyExcerpt: "",
        attribution: "marker" as const,
        priority: 1 as const,
      };
      store.replaceComments("run_done", [
        { ...finding, kind: "summary", priority: null },
        finding,
        { ...finding, githubId: "d", priority: null },
      ]);
      const read = (number: number, repo = "example/example") =>
        harness.behavior.callRpc("pullRequestReview", { repo, number });

      const runnable = { canRunAgain: true, reason: null };
      expect(await read(1)).toEqual({ state: "none", finishedAt: null, findings: 0, ...runnable });
      expect(await read(2)).toEqual({
        state: "running",
        finishedAt: null,
        findings: 0,
        canRunAgain: false,
        reason: "A SlopCop review of this pull request is already running.",
      });
      expect(await read(3)).toEqual({
        state: "done",
        finishedAt: "2026-11-09T00:00:00.000Z",
        findings: 2,
        ...runnable,
      });
      expect(await read(4)).toEqual({
        state: "failed",
        finishedAt: new Date(20).toISOString(),
        findings: 0,
        ...runnable,
      });
      expect(await read(5)).toMatchObject({ state: "none" });
      expect(await read(1, "other/repo")).toEqual({
        state: "none",
        finishedAt: null,
        findings: 0,
        canRunAgain: false,
        reason: "No enabled SlopCop rule reviews pull requests in other/repo.",
      });
    } finally {
      await harness.lifecycle.dispose();
    }
  });

  it("starts one run per head however often Run again is pressed", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "slopcop" });
    try {
      await plugin(bb);
      await harness.behavior.callRpc("saveRule", {
        id: null,
        rule: {
          name: "review",
          repo: "example/example",
          request: agent,
          conditions: [{ kind: "exclude_author", logins: ["bot"] }],
        },
      });
      let threads = 0;
      harness.sdk.stub("threads.spawn", () => ({ id: `thr_${(threads += 1)}` }));
      github.pullRequests = [
        makePullRequest({ number: 2, headRefOid: "head2" }),
        makePullRequest({ number: 3, headRefOid: "head3" }),
        makePullRequest({ number: 4, author: { login: "bot" } }),
      ];
      const again = (number: number) =>
        harness.behavior.callRpc("runPullRequestAgain", { repo: "example/example", number });
      const spawned = () => harness.sdk.callsTo("threads.spawn").length;
      const invalidations = harness.inspection.experimental_rpcInvalidations.length;

      expect(await again(2)).toEqual({ ok: true });
      expect(await again(2)).toEqual({ ok: true });
      expect(spawned()).toBe(1);
      expect(
        await harness.behavior.callRpc("pullRequestReview", { repo: "example/example", number: 2 }),
      ).toMatchObject({ state: "running", canRunAgain: false });
      expect(harness.inspection.experimental_rpcInvalidations.length).toBeGreaterThan(
        invalidations,
      );
      expect(harness.inspection.experimental_rpcInvalidations).toContainEqual(["review-runs"]);

      // Two presses whose GitHub reads overlap still start one run.
      let release = () => {};
      github.pullRequestGate = new Promise<void>((resolve) => (release = resolve));
      const reads = github.pullRequestReads;
      const both = Promise.all([again(3), again(3)]);
      await vi.waitFor(() => expect(github.pullRequestReads).toBe(reads + 2));
      expect(spawned()).toBe(1);
      release();
      expect(await both).toEqual([{ ok: true }, { ok: true }]);
      expect(spawned()).toBe(2);
      github.pullRequestGate = Promise.resolve();

      expect(await again(4)).toEqual({
        ok: false,
        message:
          'The SlopCop rule "review" does not review this pull request: PR author is excluded by this rule (@bot)',
      });
      expect(spawned()).toBe(2);
    } finally {
      await harness.lifecycle.dispose();
    }
  });
});

describe("follow-up reviews in the PR's review thread", () => {
  const SHA_A = "a".repeat(40);
  const SHA_B = "b".repeat(40);

  function requestComment(id: string, body: string): TriggerComment {
    return {
      id,
      source: "issue",
      repo: "example/example",
      prNumber: 2,
      body,
      url: `https://github.com/example/example/pull/2#issuecomment-${id}`,
      author: "dana",
      authorAssociation: "MEMBER",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  it("keeps the thread, continues it on request, and settles it when the PR closes", async () => {
    let threadStatus: "active" | "idle" = "active";
    const { bb, harness } = createFakePluginHost({
      pluginId: "slopcop",
      sdk: {
        threads: {
          spawn: () => ({ id: "thr_review" }),
          get: ({ threadId }) =>
            makeThreadResponse({ id: threadId, status: threadStatus, environmentId: "env_1" }),
          send: () => ({ ok: true, delivery: "sent" }),
          archive: ({ threadId }) => ({ archivedThreadIds: [threadId] }),
        },
        environments: {
          get: () => ({ id: "env_1", hostId: "host_1", path: "/reviews/thr_review" }) as never,
        },
      },
      experimental_callHostRpc: () => ({ path: "/reviews/thr_review" }),
    });
    try {
      await plugin(bb);
      await harness.behavior.callRpc("saveRule", {
        id: null,
        rule: {
          name: "on request",
          repo: "example/example",
          triggers: ["ready_for_review", "comment_matches"],
          commentKeywords: ["@slopcop"],
          dedupe: "once_per_pr",
          request: { projectId: "project-test", providerId: "codex", model: "test-model" },
        },
      });
      const store = createStore(bb.storage.database() as never);
      const pollUntil = async (passed: () => void) => {
        const service = harness.behavior.runService("watcher");
        await vi.waitFor(passed);
        await new Promise((resolve) => setTimeout(resolve, 0));
        service.controller.abort();
        await service.done;
      };
      const sent = () =>
        harness.sdk
          .callsTo("threads.send")
          .map(([args]) => args as { threadId: string; input: { text: string }[] });

      // The ready PR gets one full review, whose summary explains how to ask again.
      github.pullRequests = [makePullRequest({ headRefOid: SHA_A })];
      await pollUntil(() => expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(1));
      const [spawnArgs] = harness.sdk.callsTo("threads.spawn")[0]! as [{ prompt: string }];
      expect(spawnArgs.prompt).toContain("then comment `@slopcop` on this PR");

      // A request made while that review runs waits for it.
      github.recentIssueComments = [requestComment("c1", "@slopcop again please")];
      await pollUntil(() =>
        expect(store.listPendingCommentEvents("example/example")).toHaveLength(1),
      );
      expect(sent()).toEqual([]);

      const first = store.listRuns()[0]!;
      threadStatus = "idle";
      await harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: "thr_review" }),
        lastAssistantText: `${buildHeader("summary", "on request")}\n\nok\n\n${buildMarker({
          rule: "on request",
          run: first.id,
          sha: SHA_A,
          kind: "summary",
        })}`,
      });
      await vi.waitFor(() => expect(store.getRun(first.id)?.status).toBe("shadowed"));
      expect(harness.sdk.callsTo("threads.archive")).toEqual([]);

      // After a push, the waiting request continues the same thread at the new head.
      github.pullRequests = [makePullRequest({ headRefOid: SHA_B })];
      await pollUntil(() => expect(sent()).toHaveLength(1));
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(1);
      expect(harness.inspection.experimental_hostRpcCalls).toMatchObject([
        {
          method: "advance",
          hostId: "host_1",
          input: { path: "/reviews/thr_review", ref: "refs/slopcop/thr_review", head: SHA_B },
        },
      ]);
      const followUp = sent()[0]!;
      expect(followUp.threadId).toBe("thr_review");
      expect(followUp.input[0]!.text).toContain(`You last reviewed head \`${SHA_A}\``);
      expect(followUp.input[0]!.text).toContain(`--since ${SHA_A} --head ${SHA_B}`);
      const second = store.listRuns()[0]!;
      expect(second).toMatchObject({
        trigger: "comment_matches",
        status: "reviewing",
        threadId: "thr_review",
      });
      expect(followUp.input[0]!.text).toContain(`run=${second.id}`);

      // The merged PR leaves the open list, and its thread is settled.
      store.updateRun(second.id, { status: "shadowed", finishedAt: Date.now() });
      github.pullRequests = [];
      github.recentIssueComments = [];
      await pollUntil(() =>
        expect(harness.sdk.callsTo("threads.archive")).toEqual([[{ threadId: "thr_review" }]]),
      );
      expect(store.isOpenReviewThread("thr_review")).toBe(false);
    } finally {
      github.pullRequests = [];
      github.recentIssueComments = [];
      await harness.lifecycle.dispose();
    }
  });

  it("starts a fresh review when the old thread cannot continue", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "slopcop",
      sdk: {
        threads: {
          spawn: () => ({ id: "thr_fresh" }),
          get: ({ threadId }) =>
            makeThreadResponse({ id: threadId, status: "idle", environmentId: "env_1" }),
          send: () => ({ ok: true, delivery: "sent" }),
        },
        environments: {
          get: () => ({ id: "env_1", hostId: "host_1", path: "/reviews/thr_old" }) as never,
        },
      },
      experimental_callHostRpc: () => {
        throw new Error("worktree has local changes");
      },
    });
    try {
      await plugin(bb);
      await harness.behavior.callRpc("saveRule", {
        id: null,
        rule: {
          name: "on request",
          repo: "example/example",
          triggers: ["comment_matches"],
          commentKeywords: ["@slopcop"],
          request: { projectId: "project-test", providerId: "codex", model: "test-model" },
        },
      });
      const store = createStore(bb.storage.database() as never);
      const rule = store.listRules()[0]!;
      store.insertRun(
        makeRun({
          id: "run_old",
          ruleId: rule.id,
          repo: "example/example",
          prNumber: 2,
          headSha: SHA_A,
          threadId: "thr_old",
          status: "shadowed",
          finishedAt: Date.now(),
        }),
      );
      store.recordReviewThread(rule.id, "example/example", 2, "thr_old");
      github.pullRequests = [makePullRequest({ headRefOid: SHA_B })];

      const result = await harness.behavior.runCli(["dispatch", "on request", "2"]);
      expect(result, result.stderr).toMatchObject({ exitCode: 0 });
      expect(harness.sdk.callsTo("threads.send")).toEqual([]);
      expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(1);
      expect(store.getOpenReviewThread(rule.id, "example/example", 2)).toBe("thr_fresh");
    } finally {
      github.pullRequests = [];
      await harness.lifecycle.dispose();
    }
  });
});
