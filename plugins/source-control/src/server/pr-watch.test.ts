import { expect, onTestFinished, test } from "vite-plus/test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { WatchRead } from "../core/watch.ts";
import { baseline, createPrWatcher, failed, observe } from "./pr-watch.ts";
import { openStore } from "./store.ts";

const REF = { owner: "acme", repo: "api", number: 42 };
const READ: WatchRead = {
  url: "https://github.com/acme/api/pull/42",
  title: "Route gh",
  state: "open",
  baseRefName: "main",
  mergeState: "CLEAN",
  checks: { headRefOid: "c0ffee1", checks: [] },
  activity: [],
  pausedUntil: null,
};

test("each change to a thread's watches tells its banner, and Unwatch ends the watch", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "source-control" });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => harness.lifecycle.dispose());
  const changed: string[] = [];
  const watcher = createPrWatcher({
    bb,
    store: openStore(bb),
    now: () => 2_000,
    read: async () => ({ ok: true, login: "scott", value: READ }),
    changed: (threadId) => changed.push(threadId),
  });
  await watcher.watch("thr_a", REF);
  expect(changed).toEqual(["thr_a"]);
  expect(watcher.list("thr_a").map((record) => record.title)).toEqual(["Route gh"]);
  expect(await watcher.stop("thr_a", REF)).toBe(true);
  expect(changed).toEqual(["thr_a", "thr_a"]);
  expect(watcher.list("thr_a")).toEqual([]);
  expect(await watcher.stop("thr_a", REF)).toBe(false);
});

test("observe keeps cumulative seen IDs across deletions and failed treats gh timeouts as away", () => {
  const initial = baseline(
    "thr_a",
    REF,
    "scott",
    {
      ...READ,
      activity: [
        { id: "c1", line: "Comment 1" },
        { id: "c2", line: "Comment 2" },
      ],
    },
    1_000,
  );
  // Comment c1 disappears (deleted or scrolled out), then later reappears: must not re-wake.
  const withoutC1 = observe(
    initial,
    { ...READ, activity: [{ id: "c2", line: "Comment 2" }] },
    2_000,
  );
  expect(withoutC1.seen).toContain("c1");
  const backAgain = observe(
    withoutC1,
    {
      ...READ,
      activity: [
        { id: "c1", line: "Comment 1" },
        { id: "c2", line: "Comment 2" },
      ],
    },
    3_000,
  );
  expect(backAgain.pending).toEqual([]);

  // A gh timeout does not burn MAX_FAILED_POLLS.
  const timedOut = failed(
    initial,
    { ok: false, reason: "failed", message: "GitHub CLI timed out." },
    4_000,
  );
  expect(timedOut.failures).toBe(0);
  expect(timedOut.ended).toBe(false);
});

test("service.start waits for in-flight poll on abort without touching closed DB, and flush backs off on send errors", async () => {
  let sendCalls = 0;
  let nowMs = 10_000;
  const { bb, harness } = createFakePluginHost({
    pluginId: "source-control",
    sdk: {
      threads: {
        get: (async () => ({
          id: "thr_a",
          status: "idle",
          deletedAt: null,
          archivedAt: null,
        })) as never,
        send: (async () => {
          sendCalls += 1;
          throw new Error("transient send error");
        }) as never,
      },
    },
  });
  onTestFinished(() => harness.lifecycle.dispose());
  const store = openStore(bb);
  let releaseRead!: () => void;
  let readStarted!: () => void;
  const started = new Promise<void>((r) => {
    readStarted = r;
  });
  const blocked = new Promise<void>((r) => {
    releaseRead = r;
  });
  const watcher = createPrWatcher({
    bb,
    store,
    now: () => nowMs,
    read: async () => {
      readStarted();
      await blocked;
      return {
        ok: true,
        login: "scott",
        value: { ...READ, activity: [{ id: "c-new", line: "New comment" }] },
      };
    },
  });
  // Seed a watch with pending news to verify flush backoff on transient send errors.
  store.putWatch(
    "thr_a",
    "acme/api#42",
    JSON.stringify({
      ...baseline("thr_a", REF, "scott", READ, 1_000),
      pending: ["Comment from alice"],
      nextPollAt: nowMs + 60_000,
    }),
  );
  await watcher.poll();
  expect(sendCalls).toBe(1);
  // Immediately polling again respects flush backoff.
  await watcher.poll();
  expect(sendCalls).toBe(1);

  // Now make the watch due, start service, abort mid-read, and ensure service awaits settlement cleanly.
  store.putWatch(
    "thr_a",
    "acme/api#42",
    JSON.stringify({ ...baseline("thr_a", REF, "scott", READ, 1_000), nextPollAt: 1 }),
  );
  const controller = new AbortController();
  const running = watcher.service.start(controller.signal);
  await started;
  let resolved = false;
  void running.then(() => {
    resolved = true;
    return undefined;
  });
  controller.abort();
  await Promise.resolve();
  expect(resolved).toBe(false);
  releaseRead();
  await running;
  expect(resolved).toBe(true);
});
