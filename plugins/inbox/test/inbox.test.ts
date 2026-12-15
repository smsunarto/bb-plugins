import { limit } from "../src/queue";
import { writeMoves, readMoves, undoMoves, legacy } from "../src/storage";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "bun:test";
import plugin, { github, latestPage } from "../src/server";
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
test("notification maps to the PR and reads issue, review and inline discussion", async () => {
  const calls: string[] = [];
  const message = {
    user: { login: "Ana" },
    body_text: "Please check",
    created_at: sample.updated_at,
  };
  const source = github(async (path) => {
    calls.push(path);
    if (path.startsWith("/notifications")) return [sample];
    return path.includes("per_page") ? [message] : message;
  });
  const [pr] = await source.list();
  expect(pr?.target).toBe("https://github.com/team/project/pull/123");
  expect(await source.history(pr!.target)).toHaveLength(4);
  expect(await source.history("https://other.example")).toEqual([]);
  expect(calls).toEqual([
    "/notifications?per_page=100&page=1",
    "/repos/team/project/issues/123",
    "/repos/team/project/issues/123/comments?per_page=100",
    "/repos/team/project/pulls/123/reviews?per_page=100",
    "/repos/team/project/pulls/123/comments?per_page=100",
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

test("a second window and undo never overwrite other items or newer edits", () => {
  const data = new Map<string, string>([[legacy, JSON.stringify({ old: { priority: "High" } })]]);
  const store = {
    get length() {
      return data.size;
    },
    key: (i: number) => [...data.keys()][i] ?? null,
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
    removeItem: (k: string) => {
      data.delete(k);
    },
  };
  const a = writeMoves(store, ["a", "old"], { tab: "Closed" });
  const b = writeMoves(store, ["b"], { hidden: true });
  expect(readMoves(store)).toEqual({
    a: { tab: "Closed" },
    old: { tab: "Closed", priority: "High" },
    b: { hidden: true },
  });
  writeMoves(store, ["old"], { tab: "Later" });
  undoMoves(store, a);
  expect(readMoves(store)).toEqual({
    old: { priority: "High", tab: "Later" },
    b: { hidden: true },
  });
  undoMoves(store, b);
  expect(readMoves(store)).toEqual({ old: { priority: "High", tab: "Later" } });
});

test("101 comments retain the newest 100, including the short final page", async () => {
  const first = Array.from({ length: 100 }, (_, i) => i + 1);
  const got = await latestPage(
    async (url) => {
      expect(url).toBe("/comments?per_page=100&page=2");
      return "HTTP/2 200 OK\r\n\r\n[101]";
    },
    "/comments?per_page=100",
    'HTTP/2 200 OK\r\nLink: <https://api.github.com/comments?page=2&per_page=100>; rel="last"\r\n\r\n' +
      JSON.stringify(first),
  );
  expect(got).toEqual([...first.slice(1), 101]);
});

test("PR history includes change requests, inline feedback and a triggering comment outside the tail", async () => {
  const base = { user: { login: "Ana" }, created_at: sample.updated_at, body_text: "Summary" };
  const gh = github(async (path) => {
    if (path.includes("/reviews?"))
      return [{ ...base, state: "CHANGES_REQUESTED", submitted_at: sample.updated_at }];
    if (path.includes("/pulls/123/comments?"))
      return [{ ...base, path: "src/file.ts", body_text: "Inline" }];
    if (path.endsWith("/comments/9")) return { ...base, body_text: "Trigger" };
    if (path.includes("/comments?")) return [];
    return base;
  });
  const messages = await gh.history(
    "https://github.com/team/project/pull/123",
    "/pulls/comments/9",
  );
  expect(messages.map((m) => m.body)).toEqual([
    "Summary",
    "CHANGES REQUESTED\nSummary",
    "src/file.ts\nInline",
    "Trigger",
  ]);
});

test("release opens the release page from its subject", async () => {
  const url = "https://github.com/team/project/releases/tag/v1";
  const gh = github(async (path) =>
    path.startsWith("/notifications")
      ? [
          {
            ...sample,
            subject: {
              ...sample.subject,
              type: "Release",
              url: "https://api.github.com/repos/team/project/releases/123",
            },
          },
        ]
      : { html_url: url },
  );
  expect((await gh.list())[0]?.target).toBe(url);
});

test("obsolete history work never starts while waiting for a slot", async () => {
  const run = limit(1);
  const controller = new AbortController();
  const order: string[] = [];
  const first = run(async () => {
    await Promise.resolve();
    order.push("first");
  });
  const skipped = run(async () => order.push("skipped"), controller.signal).catch(() => undefined);
  const last = run(async () => order.push("last"));
  controller.abort();
  await Promise.all([first, skipped, last]);
  expect(order).toEqual(["first", "last"]);
});
