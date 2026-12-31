import { Effect } from "effect";
import { expect, test } from "vite-plus/test";
import { fork, loadedRuntime, pending, run, settle } from "../../test/run.ts";
import { call } from "./effects.ts";
import { keyedPasses } from "./passes.ts";

test("requests during a run make one more run, and wait for it", async () => {
  const runs = [pending(), pending(), pending()];
  let started = 0;
  const pass = keyedPasses(fork, () => call(() => runs[started++]!.promise));
  const done: string[] = [];
  const ask = (name: string) => run(pass("k")).then(() => done.push(name));
  const asks = [ask("a"), ask("b"), ask("c")];
  await settle();
  expect(started).toBe(1);
  runs[0]!.resolve();
  await settle();
  expect([started, done]).toEqual([2, []]);
  runs[1]!.resolve();
  await Promise.all(asks);
  expect(started).toBe(2);
  const later = ask("d");
  await settle();
  expect(started).toBe(3);
  runs[2]!.resolve();
  await later;
});

test("a requester that gives up ends only its own wait", async () => {
  const work = pending();
  const pass = keyedPasses(fork, () => call(() => work.promise));
  const stop = new AbortController();
  const first = run(pass("k"), stop.signal);
  const second = run(pass("k"));
  await settle();
  stop.abort(new Error("gave up"));
  await expect(first).rejects.toThrow("gave up");
  work.resolve();
  await expect(second).resolves.toBeUndefined();
});

test("a failure reaches everyone waiting, and the next request starts afresh", async () => {
  let fail = true;
  const pass = keyedPasses(fork, () => (fail ? Effect.fail(new Error("unreadable")) : Effect.void));
  await expect(run(pass("k"))).rejects.toThrow("unreadable");
  fail = false;
  await expect(run(pass("k"))).resolves.toBeUndefined();
});

test("keys do not wait for each other", async () => {
  const slow = pending();
  const pass = keyedPasses(fork, (key) =>
    key === "slow" ? call(() => slow.promise) : Effect.void,
  );
  const waiting = run(pass("slow"));
  await expect(run(pass("quick"))).resolves.toBeUndefined();
  slow.resolve();
  await waiting;
});

test("unloading the plugin ends a run", async () => {
  const plugin = await loadedRuntime();
  let aborted = false;
  const pass = keyedPasses(plugin.fork, () =>
    call((signal) => {
      signal.addEventListener("abort", () => (aborted = true));
      return new Promise<never>(() => {});
    }),
  );
  plugin.spawn(pass("k"));
  await settle();
  await plugin.unload();
  expect(aborted).toBe(true);
});
