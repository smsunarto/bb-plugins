import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_execHostFileCallback as execFile } from "@get-bb/plugin-sdk/process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createStore } from "../lib/db";
import { feedbackContract, MAX_NOTE, PAGE_SIZE } from "../lib/feedback-contract";
import type { Run, RunComment } from "../lib/types";
import { verifyShadow } from "../lib/verify";
import plugin from "../server";

vi.mock("@get-bb/plugin-sdk/process", () => ({ experimental_execHostFileCallback: vi.fn() }));

const list = { page: 0, filter: "all", repo: null, query: "" };
const reader = { experimental_user: { id: "reader-two" } };
const answer = {
  rating: "mixed",
  note: "Missed a case on retry.",
  findings: [{ githubId: "17", rating: "valid", note: "This can lose a write." }],
};

describe("review inbox", () => {
  let host: ReturnType<typeof createFakePluginHost>;
  let store: ReturnType<typeof createStore>;

  beforeEach(async () => {
    vi.mocked(execFile).mockReset();
    host = createFakePluginHost({ pluginId: "slopcop" });
    await plugin(host.bb);
    store = createStore(host.bb.storage.database());
  });

  afterEach(async () => host.harness.lifecycle.dispose());

  function seed(id: string, overrides: Partial<Run> = {}, note: Partial<RunComment> = {}) {
    store.insertRun({
      id,
      ruleId: "review",
      ruleName: "quality",
      repo: "acme/app",
      targetKind: "pull_request",
      prNumber: 10,
      prAuthor: "sam",
      prTitle: "Keep the last write",
      headSha: "abcdef",
      trigger: "manual",
      triggerEventId: null,
      status: "commented",
      mode: "live",
      detail: null,
      threadId: "thr_same",
      startedAt: 10,
      finishedAt: 20,
      commentCount: 1,
      ...overrides,
    });
    store.replaceComments(id, [
      {
        runId: id,
        kind: "inline",
        githubId: "17",
        path: "src/write.ts",
        line: 5,
        bodyExcerpt: "Avoid the race.",
        body: "Avoid the race.",
        priority: 1,
        url: "https://github.com/acme/app/pull/10#discussion_r17",
        attribution: "marker",
        ...note,
      },
    ]);
  }

  it("finds only finished PR reviews across the full history and handles ties at page edges", async () => {
    const api = host.harness.behavior;
    seed("issue", { targetKind: "issue" });
    seed("running", { status: "reviewing" });
    seed("empty");
    store.replaceComments("empty", []);
    for (let i = 0; i < PAGE_SIZE; i++) seed(`page-${String(i).padStart(2, "0")}`);
    seed("older", {
      startedAt: 2,
      repo: "other/project",
      prNumber: 83,
      prAuthor: "pat",
      mode: "shadow",
      status: "shadowed",
    });
    const first = feedbackContract.listReviews.output.parse(await api.callRpc("listReviews", list));
    expect(first.total).toBe(PAGE_SIZE + 1);
    expect(first.rows).toHaveLength(PAGE_SIZE);
    expect(first.rows[0]).toMatchObject({ id: "page-23", findingCount: 1, reviewed: false });
    expect(first.rows[0]).not.toHaveProperty("comments");
    expect(first.repos).toEqual(["acme/app", "other/project"]);
    expect(first.next).toBe("older");
    expect(await api.callRpc("listReviews", { ...list, page: 1 })).toMatchObject({
      rows: [{ id: "older" }],
      previous: "page-00",
      next: null,
    });
    for (const query of ["@PAT", "#83", "project#83", "OTHER/PROJECT"]) {
      expect(await api.callRpc("listReviews", { ...list, query })).toMatchObject({
        rows: [{ id: "older" }],
      });
    }
    expect(await api.callRpc("listReviews", { ...list, query: "%' OR 1=1" })).toMatchObject({
      total: 0,
    });
    expect(
      await api.callRpc("listReviews", { ...list, query: "LAST WRITE", repo: "acme/app" }),
    ).toMatchObject({ total: PAGE_SIZE });
    expect(execFile).not.toHaveBeenCalled();
  });

  it("lists each review with its most urgent finding", async () => {
    const [inline] = (seed("mixed"), store.listComments("mixed"));
    store.replaceComments("mixed", [
      { ...inline!, githubId: "20", priority: 2 },
      { ...inline!, githubId: "21", priority: 0 },
      { ...inline!, githubId: "22", priority: null },
      // The summary's own rating is not a finding.
      { ...inline!, githubId: "23", kind: "summary", path: null, line: null, priority: 1 },
    ]);
    seed("unrated", {}, { priority: null });
    seed("minor");
    // Recorded before P3 folded into P2.
    host.bb.storage
      .database()
      .prepare("UPDATE run_comments SET priority = 3 WHERE run_id = ?")
      .run("minor");
    seed("clean", {}, { kind: "summary", path: null, line: null, priority: 0 });
    const { rows } = feedbackContract.listReviews.output.parse(
      await host.harness.behavior.callRpc("listReviews", list),
    );
    expect(Object.fromEntries(rows.map((row) => [row.id, row.topPriority]))).toEqual({
      mixed: 0,
      unrated: null,
      minor: 2,
      clean: null,
    });
  });

  it("isolates users, reruns and exports, survives reload and re-verification, and clears a saved answer", async () => {
    seed("first");
    seed("again");
    const runId = "first";
    const write = { runId, expectedRevision: 0, feedback: answer };
    let api = host.harness.behavior;
    const saved = await api.callRpc("saveFeedback", write);
    expect(saved).toMatchObject({ revision: 1, feedback: answer });
    expect(await api.callRpc("saveFeedback", write)).toEqual(saved);
    expect(await api.callRpc("reviewDetail", { runId }, reader)).toMatchObject({
      saved: { feedback: null },
    });
    expect(await api.callRpc("reviewDetail", { runId: "again" })).toMatchObject({
      saved: { feedback: null },
    });
    expect(await api.callRpc("listReviews", { ...list, filter: "reviewed" }, reader)).toMatchObject(
      { total: 0 },
    );
    expect(await api.callRpc("exportFeedback", { after: null }, reader)).toEqual({
      entries: [],
      next: null,
    });
    expect(await api.callRpc("listReviews", { ...list, filter: "pending" })).toMatchObject({
      rows: [{ id: "again" }],
    });
    const [initial] = store.listComments(runId);
    store.replaceComments(runId, [{ ...initial, githubId: "18" }, initial]);
    host = await host.harness.lifecycle.reload(plugin);
    api = host.harness.behavior;
    expect(await api.callRpc("reviewDetail", { runId })).toMatchObject({ saved });
    expect(await api.callRpc("exportFeedback", { after: null })).toMatchObject({
      entries: [
        {
          run: { id: runId, headSha: "abcdef", repo: "acme/app", prNumber: 10 },
          feedback: answer,
          targets: [{ githubId: "17", path: "src/write.ts", line: 5, priority: 1 }],
        },
      ],
      next: null,
    });
    await expect(api.callRpc("saveFeedback", { ...write, feedback: null })).rejects.toMatchObject({
      code: "conflict",
    });
    expect(
      await api.callRpc("saveFeedback", { runId, expectedRevision: 1, feedback: null }),
    ).toMatchObject({ revision: 2, feedback: null });
    await expect(api.callRpc("saveFeedback", write)).rejects.toMatchObject({ code: "conflict" });
    expect(await api.callRpc("listReviews", { ...list, filter: "pending" })).toMatchObject({
      total: 2,
    });
    expect(await api.callRpc("exportFeedback", { after: null })).toEqual({
      entries: [],
      next: null,
    });
    expect(execFile).not.toHaveBeenCalled();
  });

  it("rejects invalid, unknown and duplicated findings without changing the saved review", async () => {
    seed("valid");
    seed("skipped", { status: "skipped" });
    const api = host.harness.behavior;
    const save = (feedback: unknown, runId = "valid") =>
      api.callRpc("saveFeedback", { runId, expectedRevision: 0, feedback });
    for (const run of ["skipped", "not-a-run"])
      await expect(save(answer, run)).rejects.toMatchObject({ code: "not_found" });
    await expect(save({ ...answer, note: "x".repeat(MAX_NOTE + 1) })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(save({ ...answer, rating: "bogus" })).rejects.toMatchObject({
      code: "invalid_input",
    });
    await expect(
      save({ ...answer, findings: [...answer.findings, ...answer.findings] }),
    ).rejects.toMatchObject({ code: "invalid" });
    await expect(
      save({ ...answer, findings: [{ ...answer.findings[0], githubId: "other" }] }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(await save({ rating: null, note: "   ", findings: [] })).toEqual({
      feedback: null,
      revision: 0,
      updatedAt: null,
    });
    expect(await save({ rating: null, note: "  Needs examples. ", findings: [] })).toMatchObject({
      revision: 1,
      feedback: { note: "Needs examples." },
    });
  });

  it("keeps long shadow text and formatting in the reader, off GitHub and out of Activity payloads", async () => {
    seed("shadow", { mode: "shadow", status: "shadowed" });
    const text = "## Verdict\n\n" + "details ".repeat(500) + "final-paragraph";
    const result = verifyShadow({
      runId: "shadow",
      finalMessage:
        "🚨 **SLOP COP** 🚨 · `quality`\n\n" +
        text +
        "\n<!-- slopcop:rule=quality run=shadow kind=summary -->",
    });
    store.replaceComments("shadow", result.comments);
    const api = host.harness.behavior;
    const input = { runId: "shadow" };
    expect(await api.callRpc("reviewDetail", input)).toMatchObject({ comments: [{ body: text }] });
    expect(JSON.stringify(await api.callRpc("getRunComments", input))).not.toContain(
      "final-paragraph",
    );
    await api.callRpc("completeReview", input);
    expect(execFile).not.toHaveBeenCalled();
  });

  function legacyShadow(id: string, summary: string, threadId: string | null = "thr_same") {
    seed(id, { mode: "shadow", status: "shadowed", threadId });
    const message =
      "🚨 **SLOP COP** 🚨 · `quality`\n\n" +
      summary +
      "\n<!-- slopcop:rule=quality run=" +
      id +
      " sha=abcdef kind=summary -->";
    const [{ body: _body, ...excerpt }] = verifyShadow({
      runId: id,
      finalMessage: message,
    }).comments;
    store.replaceComments(id, [excerpt]);
    return message;
  }

  it("restores the original Markdown from this shadow run and keeps its verified record intact", async () => {
    const summary =
      "> **Check these**\n\n- First `file.ts`\n- Second\n\n" +
      "context ".repeat(300) +
      "beyond the cutoff";
    const output = legacyShadow("older", summary);
    host.harness.sdk.stub("threads.output", () => ({ output }));
    const { behavior: api, sdk } = host.harness;
    const input = { runId: "older" };
    const before = store.listComments("older");
    expect(before[0]!.bodyExcerpt.endsWith("…")).toBe(true);
    expect(await api.callRpc("completeReview", input)).toEqual({ missing: 0 });
    expect(await api.callRpc("reviewDetail", input)).toMatchObject({
      comments: [{ body: summary }],
    });
    expect(store.listComments("older")).toEqual(before);
    await api.callRpc("completeReview", input);
    expect(sdk.callsTo("threads.output")).toHaveLength(1);
    expect(sdk.callsTo("threads.output")[0]?.[0]).toMatchObject({ threadId: "thr_same" });
    expect(execFile).not.toHaveBeenCalled();
  });

  it("never borrows another turn, replaces edited text, or calls GitHub to recover a shadow", async () => {
    const body = "## Notes\n\n- One\n- Two";
    const output = legacyShadow("original", body);
    legacyShadow("followup", body);
    legacyShadow("unlinked", body, null);
    const api = host.harness.behavior;
    const complete = (runId: string) => api.callRpc("completeReview", { runId });
    host.harness.sdk.stub("threads.output", () => ({ output }));
    expect(await complete("unlinked")).toEqual({ missing: 1 });
    expect(host.harness.sdk.callsTo("threads.output")).toHaveLength(0);
    expect(await complete("followup")).toEqual({ missing: 1 });
    for (const other of [
      body,
      output.replace("One", "Three"),
      output.replace("Two", "Two and more"),
      null,
    ]) {
      host.harness.sdk.stub("threads.output", () => ({ output: other }));
      expect(await complete("original")).toEqual({ missing: 1 });
    }
    host.harness.sdk.stub("threads.output", () => {
      throw new Error("Missing thread");
    });
    expect(await complete("original")).toEqual({ missing: 1 });
    expect(await api.callRpc("reviewDetail", { runId: "original" })).toMatchObject({
      comments: [{ body: null }],
    });
    expect(execFile).not.toHaveBeenCalled();
  });

  it("gives structured shadow findings independent feedback and exports their actual locations", async () => {
    const summary = "Keep the queue.\n\n---\n\n### Inline comments\n\n";
    const sub = "**`src/queue.ts:9`** *(P1 · J)*\n\n";
    const output = legacyShadow(
      "group",
      summary + sub + "First **case**.\n\n" + sub + "Second `case`.",
    );
    host.harness.sdk.stub("threads.output", () => ({ output }));
    const api = host.harness.behavior;
    const input = { runId: "group" };
    await api.callRpc("completeReview", input);
    const { comments } = feedbackContract.reviewDetail.output.parse(
      await api.callRpc("reviewDetail", input),
    );
    expect(comments).toMatchObject([
      { kind: "summary", body: "Keep the queue." },
      {
        kind: "inline",
        body: "First **case**.",
        path: "src/queue.ts",
        line: 9,
        priority: 1,
        category: "J",
        githubId: null,
      },
      { kind: "inline", body: "Second `case`.", githubId: null },
    ]);
    expect(store.listComments("group")).toHaveLength(1);
    expect(await api.callRpc("listReviews", list)).toMatchObject({
      rows: [{ id: "group", findingCount: 2, topPriority: 1 }],
    });
    const ids = comments.slice(1).map((c) => c.shadowId);
    expect(new Set(ids).size).toBe(2);
    const item = { shadowId: ids[1], rating: "wrong_priority", note: "P2 is enough" };
    const feedback = { rating: null, note: "", findings: [item] };
    const write = { ...input, expectedRevision: 0, feedback };
    await expect(
      api.callRpc("saveFeedback", {
        ...write,
        feedback: { ...feedback, findings: [{ ...item, shadowId: "shadow:invalid" }] },
      }),
    ).rejects.toMatchObject({ code: "invalid" });
    expect(await api.callRpc("saveFeedback", write)).toMatchObject({ revision: 1, feedback });
    expect(await api.callRpc("exportFeedback", { after: null })).toMatchObject({
      entries: [
        {
          feedback,
          targets: [
            {
              shadowId: ids[1],
              githubId: null,
              path: "src/queue.ts",
              line: 9,
              bodyExcerpt: "Second `case`.",
            },
          ],
        },
      ],
    });
    expect(execFile).not.toHaveBeenCalled();
  });

  it("keeps unrecognized shadow sections intact as Markdown", async () => {
    const body = "Intro.\n\n---\n\n### Inline comments\n\n- `a.ts:10` is missing tests.";
    const output = legacyShadow("freeform", body);
    host.harness.sdk.stub("threads.output", () => ({ output }));
    const input = { runId: "freeform" };
    await host.harness.behavior.callRpc("completeReview", input);
    expect(await host.harness.behavior.callRpc("reviewDetail", input)).toMatchObject({
      comments: [{ body }],
    });
  });

  it("fills a legacy excerpt once by GitHub identity, preserving other runs and excluding edited bodies", async () => {
    seed("old", {}, { body: undefined, bodyExcerpt: "Avoid…" });
    seed("edited", {}, { body: undefined, bodyExcerpt: "A different finding…" });
    const api = host.harness.behavior;
    const patch = "@@ -1 +1 @@\n-old\n+new";
    vi.mocked(execFile).mockImplementation(((
      _bin: string,
      args: string[],
      _opts: unknown,
      done: (err: null, stdout: string, stderr: string) => void,
    ) => {
      expect(args).toEqual([
        "api",
        "--paginate",
        "repos/acme/app/pulls/10/comments",
        "--jq",
        ".[]",
      ]);
      done(
        null,
        [18, 17]
          .map((id) =>
            JSON.stringify({
              id,
              body: `Avoid **this** race (${id}).`,
              path: "src/write.ts",
              line: 5,
              diff_hunk: patch,
              html_url: `https://github.com/acme/app/pull/10#discussion_r${id}`,
            }),
          )
          .join("\n"),
        "",
      );
    }) as never);
    expect(await api.callRpc("completeReview", { runId: "old" })).toEqual({ missing: 0 });
    expect(await api.callRpc("reviewDetail", { runId: "old" })).toMatchObject({
      comments: [{ githubId: "17", body: "Avoid **this** race (17).", diffHunk: patch }],
    });
    await api.callRpc("completeReview", { runId: "old" });
    expect(execFile).toHaveBeenCalledTimes(1);
    expect(await api.callRpc("completeReview", { runId: "edited" })).toEqual({ missing: 1 });
    expect(await api.callRpc("reviewDetail", { runId: "edited" })).toMatchObject({
      comments: [{ body: null }],
    });
  });
});
