import { limit } from "../src/queue";
import { writeMoves, readMoves, undoMoves, legacy, refreshEdits, editPrefix } from "../src/storage";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "bun:test";
import plugin, { github, latestPage, resolveRelease } from "../src/server";
import { rows } from "../src/model";
function fakeStore() {
  const data = new Map<string, string>([[legacy, JSON.stringify({ old: { priority: "High" } })]]);
  return {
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
}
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
  const store = fakeStore();
  writeMoves(store, [key], { tab: "Closed", hidden: true });
  const before = readMoves(store);
  writeMoves(store, [key], { tab: "Later", moved: 0 });
  const state = readMoves(store);
  expect(rows("GitHub", items, before, 1)[0]?.hidden).toBe(true);
  expect(rows("Agents", items, state, 1)[0]?.tab).toBe("Needs you");
  expect(rows("GitHub", items, state, 1)[0]?.tab).toBe("Later");
  expect(rows("GitHub", items, state, 86400000)[0]?.tab).toBe("Needs you");
});

test("Agents resolves each pending request and reads history only on demand", async () => {
  const payloads = [
    { kind: "user_question", questions: [{ prompt: "When?" }] },
    { kind: "approval", subject: { kind: "plan", plan: "Release plan" } },
    { kind: "approval", subject: { kind: "command" }, reason: "Run tests?" },
    { kind: "plugin/form", title: "Choose a date" },
  ];
  let reads = 0;
  const { bb, harness } = createFakePluginHost({
    pluginId: "inbox",
    sdk: {
      threads: {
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
    expect(
      await Promise.all(
        payloads.map((_, i) =>
          harness.behavior.callRpc("pending", { threadId: String(i), revision: 123 }),
        ),
      ),
    ).toEqual(
      ["When?", "Release plan", "Run tests?", "Choose a date"].map((body) =>
        expect.objectContaining({ body }),
      ),
    );
    expect(reads).toBe(0);
    expect(await harness.behavior.callRpc("history", { source: "Agents", target: "0" })).toEqual({
      partial: false,
      messages: [
        expect.objectContaining({ body: "Hello" }),
        expect.objectContaining({ body: "When?" }),
      ],
    });
  } finally {
    await harness.lifecycle.dispose();
  }
});

test("undo cannot roll back a later move with the same priority", () => {
  const store = fakeStore();
  writeMoves(store, ["a"], { priority: "Medium" });
  const undo = writeMoves(store, ["a"], { priority: "High" });
  writeMoves(store, ["a"], { priority: "Low" });
  writeMoves(store, ["a"], { priority: "High" });
  undoMoves(store, undo);
  expect(readMoves(store).a).toEqual({ priority: "High" });
  expect(refreshEdits(store, {}, ["a"]).a).toEqual(readMoves(store).a);
});

test("a second window and undo never overwrite other items or newer edits", () => {
  const store = fakeStore();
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

test("release lookup is deferred and cannot hold back a neighboring issue", async () => {
  const url = "https://github.com/team/project/releases/tag/v1";
  const calls: string[] = [];
  const get = async (path: string) => {
    calls.push(path);
    if (path.startsWith("/notifications"))
      return [
        sample,
        {
          ...sample,
          id: "8",
          subject: {
            ...sample.subject,
            type: "Release",
            url: "https://api.github.com/repos/team/project/releases/123",
          },
        },
      ];
    return { html_url: url };
  };
  const items = await github(get).list();
  expect(items).toHaveLength(2);
  expect(calls).toHaveLength(1);
  expect(await resolveRelease(items[1]!.target, get)).toBe(url);
  expect(calls[1]).toBe("/repos/team/project/releases/123");
});
test("one failed reviews endpoint retains the issue, conversation, inline comment and trigger", async () => {
  const gh = github(async (path) => {
    const msg = { user: null, body_text: path, created_at: sample.updated_at };
    if (path.includes("/reviews?")) throw Error("unavailable");
    return path.includes("per_page") ? [msg] : msg;
  });
  let partial = false;
  const items = await gh.history(
    "https://github.com/team/project/pull/123",
    "/issues/comments/7",
    () => {
      partial = true;
    },
  );
  expect(partial).toBe(true);
  expect(items.map((i) => i.body)).toEqual([
    "/repos/team/project/issues/123",
    "/repos/team/project/issues/123/comments?per_page=100",
    "/repos/team/project/pulls/123/comments?per_page=100",
    "/repos/team/project/issues/comments/7",
  ]);
});
test("an interleaved edit survives another window's write and undo", () => {
  const store = fakeStore();
  const paused = {
    ...store,
    setItem(key: string, value: string) {
      writeMoves(store, ["B"], { hidden: true });
      store.setItem(key, value);
    },
  };
  const undo = writeMoves(paused, ["A"], { tab: "Closed" });
  expect(readMoves(store)).toMatchObject({ A: { tab: "Closed" }, B: { hidden: true } });
  const overlapping = {
    ...store,
    removeItem(key: string) {
      writeMoves(store, ["C"], { tab: "Later" });
      store.removeItem(key);
    },
  };
  undoMoves(overlapping, undo);
  expect(readMoves(store)).toEqual({
    B: { hidden: true },
    C: { tab: "Later" },
    old: { priority: "High" },
  });
});
test("a bulk change reads only the modified keys on the other tab, without enumerating storage", () => {
  const store = fakeStore();
  const initial = readMoves(store);
  const ids = Array.from({ length: 1000 }, (_, i) => "GitHub:" + i);
  const undo = writeMoves(store, ids, { tab: "Closed" });
  const reads: string[] = [];
  const listener = {
    ...store,
    key: () => {
      throw Error("Rescanned storage");
    },
    getItem: (k: string) => {
      reads.push(k);
      return store.getItem(k);
    },
  };
  const next = refreshEdits(listener, initial, ids);
  expect(reads).toEqual(ids.map((k) => editPrefix + k));
  expect(next).toEqual(readMoves(store));
  undoMoves(store, undo);
  expect(refreshEdits(listener, next, ids)).toEqual(initial);
});
test("existing v3 moves survive first edit, undo and reload", () => {
  const store = fakeStore();
  store.setItem("inbox.moves.v3", JSON.stringify({ A: { priority: "Low" } }));
  const undo = writeMoves(store, ["A"], { tab: "Later" });
  expect(readMoves(store)).toEqual({ A: { priority: "Low", tab: "Later" } });
  undoMoves(store, undo);
  expect(readMoves(store)).toEqual({ A: { priority: "Low" } });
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

test("badge reads only the specified Captain and returns open ask IDs", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "inbox",
    sdk: {
      plugins: {
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          expect({ pluginId, method, input }).toEqual({
            pluginId: "captain",
            method: "asks",
            input: { captainId: "thr_a" },
          });
          return outputSchema.parse({
            items: [
              { kind: "ask", id: "a1", answer: null, detail: "not needed" },
              { kind: "ask", id: "a2", answer: "Hold" },
              { kind: "health" },
            ],
          });
        },
      },
    },
  });
  try {
    plugin(bb);
    expect(await harness.behavior.callRpc("openAskIds", { captainId: "thr_a" })).toEqual(["a1"]);
  } finally {
    await harness.lifecycle.dispose();
  }
});
