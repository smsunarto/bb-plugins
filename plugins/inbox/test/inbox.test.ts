import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "bun:test";
import plugin, { github } from "../src/server";
import { apply, rows } from "../src/model";
const sample = {
  id: "7",
  updated_at: "2026-12-01T12:00:00Z",
  reason: "review_requested",
  repository: { full_name: "team/project" },
  subject: {
    type: "PullRequest",
    url: "https://api.github.com/repos/team/project/pulls/123",
    title: "Review this",
  },
};
test("notification maps to a browser URL and history reads only the related issue", async () => {
  const calls: string[] = [];
  const message = {
    user: { login: "Ana" },
    body_text: "Please check",
    created_at: sample.updated_at,
  };
  const source = github(async (path) => {
    calls.push(path);
    if (path.startsWith("/notifications")) return [sample];
    return path.includes("comments") ? [message] : message;
  });
  const [pr] = await source.list();
  expect(pr?.target).toBe("https://github.com/team/project/pull/123");
  expect(await source.history(pr!.target)).toHaveLength(2);
  expect(await source.history("https://other.example")).toEqual([]);
  expect(calls).toEqual([
    "/notifications?per_page=100&page=1",
    "/repos/team/project/issues/123",
    "/repos/team/project/issues/123/comments?per_page=100",
  ]);
});
test("local changes survive serialization, isolate sources and expire after a day", async () => {
  const items = await github(async () => [sample]).list();
  const key = rows("GitHub", items, {}, 0)[0]!.key;
  const before = apply({}, [key], { tab: "Closed", hidden: true });
  const state = apply(JSON.parse(JSON.stringify(before)), [key], { tab: "Later", moved: 0 });
  expect(rows("GitHub", items, before, 1)[0]?.hidden).toBe(true);
  expect(rows("Agents", items, state, 1)[0]?.tab).toBe("Needs you");
  expect(rows("GitHub", items, state, 1)[0]?.tab).toBe("Later");
  expect(rows("GitHub", items, state, 86400000)[0]?.tab).toBe("Needs you");
});

test("Agents lists each waiting thread, skips settled threads and reads history on demand", async () => {
  const payloads = [
    { kind: "user_question", questions: [{ prompt: "When?" }] },
    { kind: "approval", subject: { kind: "plan", plan: "Release plan" } },
    { kind: "approval", subject: { kind: "command" }, reason: "Run tests?" },
    { kind: "plugin/form", title: "Choose a date" },
  ];
  const threads = payloads.map((_, i) => ({
    id: String(i),
    title: "Thread " + i,
    providerId: "agent",
    hasPendingInteraction: true,
  }));
  let reads = 0;
  const { bb, harness } = createFakePluginHost({
    pluginId: "inbox",
    sdk: {
      threads: {
        list: async () => [...threads, { id: "5", hasPendingInteraction: false }] as never,
        interactions: {
          list: async ({ threadId }) =>
            [{ createdAt: 123, payload: payloads[Number(threadId)] }] as never,
        },
        events: {
          list: async () => {
            reads++;
            return [
              { createdAt: 1, data: { item: { type: "agentMessage", text: "Hello" } } },
            ] as never;
          },
        },
      },
    },
  });
  try {
    plugin(bb);
    expect(await harness.behavior.callRpc("list", { source: "Agents" })).toEqual(
      ["When?", "Release plan", "Run tests?", "Choose a date"].map((body) =>
        expect.objectContaining({ body }),
      ),
    );
    expect(reads).toBe(0);
    expect(await harness.behavior.callRpc("history", { source: "Agents", target: "0" })).toEqual([
      expect.objectContaining({ body: "Hello" }),
      expect.objectContaining({ body: "When?" }),
    ]);
  } finally {
    await harness.lifecycle.dispose();
  }
});
