import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { experimental_execHostFileCallback as execFile } from "@get-bb/plugin-sdk/process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createStore } from "../lib/db";
import { feedbackContract, MAX_NOTE } from "../lib/feedback-contract";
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
