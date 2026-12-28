import { limit } from "../src/queue";
import { writeMoves, readMoves, undoMoves, legacy, refreshEdits, editPrefix } from "../src/storage";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test } from "bun:test";
import plugin from "../src/server";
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
test("local changes survive serialization, isolate sources and expire after a day", () => {
  const items = [
    { id: "7", target: "7", title: "Review", place: "bb", sender: "agent", body: "", time: 0 },
  ];
  const key = rows("Agents", items, {}, 0)[0]!.key;
  const store = fakeStore();
  writeMoves(store, [key], { tab: "Closed", hidden: true });
  const before = readMoves(store);
  writeMoves(store, [key], { tab: "Later", moved: 0 });
  const state = readMoves(store);
  expect(rows("Agents", items, before, 1)[0]?.hidden).toBe(true);
  expect(rows("Captain", items, state, 1)[0]?.tab).toBe("Needs you");
  expect(rows("Agents", items, state, 1)[0]?.tab).toBe("Later");
  expect(rows("Agents", items, state, 86400000)[0]?.tab).toBe("Needs you");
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
    expect(await harness.behavior.callRpc("history", { threadId: "0" })).toEqual([
      expect.objectContaining({ body: "Hello" }),
      expect.objectContaining({ body: "When?" }),
    ]);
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
  const ids = Array.from({ length: 1000 }, (_, i) => "Agents:" + i);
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

test("moves saved for a source Inbox no longer lists stay inert and stored", () => {
  const store = fakeStore();
  store.setItem("inbox.item.v2:Removed:1", JSON.stringify({ tab: "Later", moved: 0 }));
  store.setItem(editPrefix + "Removed:2", JSON.stringify({ tab: "Closed" }));
  writeMoves(store, ["Agents:7"], { priority: "High" });
  const items = [
    { id: "7", target: "7", title: "Review", place: "bb", sender: "agent", body: "", time: 0 },
  ];
  expect(rows("Agents", items, readMoves(store), 1)).toMatchObject([
    { key: "Agents:7", tab: "Needs you", priority: "High" },
  ]);
  expect(rows("Captain", items, readMoves(store), 1)[0]).toMatchObject({ priority: "Medium" });
  expect(store.getItem("inbox.item.v2:Removed:1")).not.toBeNull();
  expect(store.getItem(editPrefix + "Removed:2")).not.toBeNull();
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
