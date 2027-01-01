import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { pullRequestsForThreads } from "../src/server/issues/threads.ts";

const pullRequest = (number: number, state = "open") => ({
  number,
  title: "Fix the pill",
  url: `https://github.com/acme/bb/pull/${number}`,
  state,
});
const old = { state: "read", at: Date.now() - 120_000 };
const change = (row: ReturnType<typeof pullRequest> | null, forge: object = old) => ({
  state: "change",
  pullRequest: row,
  forge,
});
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}
const threads = (ids: string[], liveStatus = "working") =>
  ids.map((threadId) => ({ threadId, liveStatus }));

/** Source Control as another plugin reaches it, over `rows` by thread. */
function sourceControl(
  rows: Record<string, unknown>,
  refresh: (threadId: string, signal?: AbortSignal) => unknown = () => null,
) {
  const reads: string[][] = [];
  const refreshed: string[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "linear-agent",
    sdk: {
      plugins: {
        callRpc: async ({ pluginId, method, input, signal, outputSchema }) => {
          expect(pluginId).toBe("source-control");
          if (method === "refreshThread") {
            const { threadId } = input as unknown as { threadId: string };
            refreshed.push(threadId);
            return outputSchema.parse(await refresh(threadId, signal));
          }
          const { keys } = input as unknown as { keys: string[] };
          reads.push(keys);
          return outputSchema.parse(Object.fromEntries(keys.map((key) => [key, rows[key]])));
        },
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  return { bb, reads, refreshed };
}

test("each pull request comes once, with its threads, and unread threads are named", async () => {
  const fresh = { state: "read", at: Date.now() };
  const { bb } = sourceControl({
    thr_a: change(pullRequest(7), fresh),
    thr_b: { state: "none" },
    thr_c: change(null, { state: "failed", at: Date.now() }),
    thr_d: change(pullRequest(7), fresh),
    thr_e: { state: "a shape from the future" },
    thr_f: change(null, fresh),
  });
  const ids = ["thr_a", "thr_b", "thr_c", "thr_d", "thr_e", "thr_f"];
  expect(await pullRequestsForThreads(bb, threads(ids))).toEqual({
    pullRequests: [{ ...pullRequest(7), threadIds: ["thr_a", "thr_d"] }],
    unavailableThreadIds: ["thr_c", "thr_e"],
  });
});

test("only a live thread whose pull request may have moved is read again", async () => {
  const { bb, refreshed } = sourceControl({
    thr_old: change(pullRequest(1)),
    thr_merged: change(pullRequest(2, "merged")),
    thr_archived: change(pullRequest(3)),
    thr_completed: change(pullRequest(4)),
  });
  const { pullRequests } = await pullRequestsForThreads(bb, [
    ...threads(["thr_old", "thr_merged"]),
    ...threads(["thr_archived"], "archived"),
    ...threads(["thr_completed"], "completed"),
  ]);
  expect(refreshed).toEqual(["thr_old"]);
  expect(pullRequests.map(({ number }) => number)).toEqual([1, 2, 3, 4]);
});

test("sleeping hosts hold only their own slots, each with its own deadline", async () => {
  const healthy = deferred();
  const ids = ["thr_healthy", "thr_asleep1", "thr_asleep2"];
  const rows: Record<string, unknown> = Object.fromEntries(
    ids.map((id) => [id, { state: "pending" }]),
  );
  const signals = new Set<AbortSignal | undefined>();
  const { bb } = sourceControl(rows, async (threadId, signal) => {
    signals.add(signal);
    if (threadId !== "thr_healthy") return healthy.promise;
    rows[threadId] = change(pullRequest(42));
    healthy.resolve();
  });
  expect(await pullRequestsForThreads(bb, threads(ids))).toMatchObject({
    pullRequests: [{ number: 42, threadIds: ["thr_healthy"] }],
    unavailableThreadIds: ["thr_asleep1", "thr_asleep2"],
  });
  expect(signals.size).toBe(3);
});

test("no refresh starts once the read's time is up", async () => {
  let clock = 1_000_000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
  onTestFinished(() => now.mockRestore());
  const ids = Array.from({ length: 10 }, (_, i) => `thr_${i}`);
  const { bb, refreshed } = sourceControl(
    Object.fromEntries(ids.map((id) => [id, { state: "pending" }])),
    // Time passes while the host answers, after every free slot has started.
    () => queueMicrotask(() => (clock += 21_000)),
  );
  expect((await pullRequestsForThreads(bb, threads(ids))).unavailableThreadIds).toHaveLength(10);
  expect(refreshed).toHaveLength(8);
});

test("reads go out 200 threads at a time, and one thread is refreshed once at a time", async () => {
  const gate = deferred();
  const ids = Array.from({ length: 201 }, (_, i) => `thr_${i}`);
  const fresh = change(null, { state: "read", at: Date.now() });
  const { bb, reads, refreshed } = sourceControl(
    { ...Object.fromEntries(ids.map((id) => [id, fresh])), thr_shared: change(pullRequest(9)) },
    () => gate.promise,
  );
  await pullRequestsForThreads(bb, threads(ids));
  expect(reads.map(({ length }) => length)).toEqual([200, 1]);
  const both = [1, 2].map(() => pullRequestsForThreads(bb, threads(["thr_shared"])));
  await vi.waitFor(() => expect(refreshed).toEqual(["thr_shared"]));
  gate.resolve();
  await Promise.all(both);
  expect(refreshed).toEqual(["thr_shared"]);
});
