import { clockSnapshot, subscribeClock } from "../src/clock";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { QueriesObserver, QueryClient } from "@tanstack/react-query";
import { expect, spyOn, test } from "bun:test";
import { priorPending, pendingQuery, combinePending } from "../src/pending";
import { rows, selectedRow } from "../src/model";
import plugin from "../src/server";

test("badge and pane retain A while B is pending, read A/B/C once and refresh only changed revisions", async () => {
  const calls: string[] = [];
  let release!: () => void;
  const block = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { bb, harness } = createFakePluginHost({
    pluginId: "inbox",
    sdk: {
      threads: {
        interactions: {
          list: async ({ threadId }) => {
            calls.push(threadId);
            if (threadId === "B") await block;
            return [
              {
                createdAt: calls.length,
                payload: { kind: "user_question", questions: [{ prompt: threadId }] },
              },
            ] as never;
          },
        },
      },
    },
  });
  plugin(bb);
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 30000, retry: false } },
  });
  const options = (id: string, latestAttentionAt = 1) =>
    pendingQuery(
      priorPending(client),
      { id, latestAttentionAt, displayTitle: id, providerId: "agent" },
      (threadId, revision) =>
        harness.behavior.callRpc("pending", { threadId, revision }) as Promise<{
          time: number;
          body: string;
        } | null>,
      false,
    );
  const a = options("A"),
    b = options("B"),
    c = options("C");
  const badge = new QueriesObserver(client, [a]);
  const pane = new QueriesObserver(client, [a]);
  // setQueries takes erased observer options, unlike the generic constructor.
  function set(observer: QueriesObserver, queries: (typeof a)[]) {
    observer.setQueries(queries as unknown as Parameters<QueriesObserver["setQueries"]>[0]);
  }
  const off = [badge.subscribe(() => {}), pane.subscribe(() => {})];
  function visible(observer: QueriesObserver) {
    return rows(
      "Agents",
      combinePending(observer.getCurrentResult() as Parameters<typeof combinePending>[0]).data,
      {},
      0,
    );
  }
  try {
    await client.fetchQuery(a);
    const current = visible(pane)[0]!.key;
    for (const observer of [badge, pane]) set(observer, [a, b]);
    for (const observer of [badge, pane])
      expect(visible(observer).map((r) => r.key)).toEqual([current]);
    expect(selectedRow(visible(pane), current, true)?.target).toBe("A");
    release();
    await client.fetchQuery(b);
    for (const observer of [badge, pane]) set(observer, [c, b, a]);
    await client.fetchQuery(c);
    expect(calls).toEqual(["A", "B", "C"]);
    expect(visible(pane).map((r) => r.target)).toEqual(["C", "B", "A"]);
    expect(selectedRow(visible(pane), current, true)?.target).toBe("A");
    const revised = options("B", 2);
    for (const observer of [badge, pane]) set(observer, [a, revised, c]);
    expect(visible(pane).map((r) => r.target)).toEqual(["A", "B", "C"]);
    await client.fetchQuery(revised);
    expect(calls).toEqual(["A", "B", "C", "B"]);
    expect(visible(pane)[0]!.key).toBe(current);
    set(pane, [revised, c]);
    expect(selectedRow(visible(pane), current, true)).toBeUndefined();
  } finally {
    release();
    off.forEach((dispose) => dispose());
    client.clear();
    await harness.lifecycle.dispose();
  }
});

test("removing the last pending agent keeps an expired GitHub detail open", () => {
  const client = new QueryClient();
  const now = Date.now() + 1000;
  const githubTime = now - 30000;
  const items = [
    { id: "G", time: 100, sender: "Ana", title: "Review", place: "repo", target: "", body: "" },
  ];
  client.setQueryData(["GitHub"], items, { updatedAt: githubTime });
  const moves = { "GitHub:G": { tab: "Later" as const, moved: githubTime + 10000 - 86400000 } };
  const agent = pendingQuery(
    priorPending(client),
    { id: "A", latestAttentionAt: 1, displayTitle: "A", providerId: "agent" },
    async () => null,
    false,
  );
  client.setQueryData(agent.queryKey, { time: 123, body: "Approval" }, { updatedAt: now });
  const observer = new QueriesObserver(client, [agent]);
  const browser = Object.assign(new EventTarget(), {
    setInterval: () => 1,
    clearInterval: () => {},
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: browser });
  const date = spyOn(Date, "now").mockReturnValue(now);
  const stop = subscribeClock(() => {});
  function draw() {
    const agents = combinePending(
      observer.getCurrentResult() as Parameters<typeof combinePending>[0],
    );
    const time = clockSnapshot();
    const all = [
      ...rows("Agents", agents.data, moves, time),
      ...rows("GitHub", client.getQueryData<typeof items>(["GitHub"])!, moves, time),
    ];
    return all.filter((row) => row.tab === "Needs you");
  }
  try {
    expect(draw().map((r) => r.key)).toEqual(["Agents:A:123", "GitHub:G"]);
    const focus = "GitHub:G";
    expect(selectedRow(draw(), focus, true)?.key).toBe(focus);
    observer.setQueries([]);
    expect(draw().map((r) => r.key)).toEqual([focus]);
    date.mockReturnValue(githubTime);
    browser.dispatchEvent(new Event("focus"));
    expect(selectedRow(draw(), focus, true)?.key).toBe(focus);
    date.mockReturnValue(now + 60000);
    browser.dispatchEvent(new Event("focus"));
    expect(clockSnapshot()).toBe(now + 60000);
  } finally {
    stop();
    date.mockRestore();
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
    observer.destroy();
    client.clear();
  }
});

test("cold pending queries share one cache scan", () => {
  const client = new QueryClient();
  const scans = spyOn(client, "getQueriesData");
  const prior = priorPending(client);
  const options = Array.from({ length: 100 }, (_, i) =>
    pendingQuery(
      prior,
      { id: String(i), latestAttentionAt: 1, displayTitle: "A", providerId: "agent" },
      async () => null,
      false,
    ),
  );
  const observer = new QueriesObserver(client, options);
  expect(scans).toHaveBeenCalledTimes(1);
  observer.destroy();
  client.clear();
});
