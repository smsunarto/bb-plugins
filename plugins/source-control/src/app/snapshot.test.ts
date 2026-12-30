// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { CheckoutChange, ThreadChange } from "../core/change.ts";
import { makeCheckoutChange } from "../../test/builders.ts";
import { readSnapshot, writeSnapshot } from "./snapshot.ts";

const KEY = "source-control:snapshot:v2";

const row = (branch: string): CheckoutChange =>
  makeCheckoutChange({ branch, localAt: 0, forgeAt: 0 });

/** A row of about `size` bytes. */
const bulky = (letter: string, size: number): CheckoutChange => ({
  ...row("big"),
  placement: { ...row("big").placement, path: letter.repeat(size) },
});

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

test("write-through cache serves repeated reads without re-parsing localStorage", () => {
  const now = 1_700_000_000_000;
  writeSnapshot("thr_1", row("a"), now);
  const parseSpy = vi.spyOn(JSON, "parse");

  expect(readSnapshot("thr_1", now + 1000)).toEqual(row("a"));
  expect(readSnapshot("thr_1", now + 2000)).toEqual(row("a"));
  expect(readSnapshot("thr_missing", now + 3000)).toBeUndefined();
  expect(parseSpy).not.toHaveBeenCalled();
});

test("cache reloads when localStorage changes directly or via a cross-tab storage event", () => {
  const now = 1_700_000_000_000;
  writeSnapshot("thr_1", row("first"), now);
  expect(readSnapshot("thr_1", now)).toEqual(row("first"));

  // Direct localStorage mutation (e.g., another script or test setup).
  localStorage.setItem(KEY, JSON.stringify({ thr_1: { row: row("second"), savedAt: now } }));
  expect(readSnapshot("thr_1", now)).toEqual(row("second"));

  // Cross-tab storage event invalidates cache even before next read.
  localStorage.setItem(KEY, JSON.stringify({ thr_1: { row: row("third"), savedAt: now } }));
  window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
  expect(readSnapshot("thr_1", now)).toEqual(row("third"));

  // Clearing localStorage drops cached entries.
  localStorage.clear();
  window.dispatchEvent(new StorageEvent("storage", { key: null }));
  expect(readSnapshot("thr_1", now)).toBeUndefined();
});

test("ignores pending rows, expires entries older than 14 days, and caps at 40 entries", () => {
  const now = 1_700_000_000_000;
  writeSnapshot("thr_pending", { state: "pending" }, now);
  expect(readSnapshot("thr_pending", now)).toBeUndefined();

  writeSnapshot("thr_old", row("stale"), now - 15 * 24 * 60 * 60_000);
  expect(readSnapshot("thr_old", now)).toBeUndefined();

  for (let i = 0; i < 45; i++) {
    writeSnapshot(`thr_${i}`, row(`r-${i}`), now + i * 1000);
  }
  expect(readSnapshot("thr_0", now + 50_000)).toBeUndefined();
  expect(readSnapshot("thr_4", now + 50_000)).toBeUndefined();
  expect(readSnapshot("thr_5", now + 50_000)).toEqual(row("r-5"));
  expect(readSnapshot("thr_44", now + 50_000)).toEqual(row("r-44"));
});

test("keeps only what is worth painting on the next visit: a read checkout, without its old problems", () => {
  const now = 1_700_000_000_000;
  const good = row("scott/good");
  const problem = { kind: "host-offline", host: "studio-mac" } as const;
  writeSnapshot("thr_1", good, now);
  // The same work, read with a warning: the work stays, the warning was that visit's.
  writeSnapshot(
    "thr_1",
    {
      ...good,
      local: { ...good.local, problem },
      forge: { ...good.forge, problem },
    },
    now,
  );
  expect(readSnapshot("thr_1", now)).toEqual(good);
  // Nothing read, or no branch of the thread's own: the last good one stays.
  writeSnapshot("thr_1", { ...good, local: { read: null, problem } }, now);
  writeSnapshot("thr_1", { ...good, branch: null, key: null }, now);
  expect(readSnapshot("thr_1", now)).toEqual(good);
  // The thread has no checkout now, and an error saved by an older bb is not painted either.
  writeSnapshot("thr_1", { state: "none", reason: "This thread's environment is gone." }, now);
  expect(readSnapshot("thr_1", now)).toBeUndefined();
  localStorage.setItem(
    KEY,
    JSON.stringify({ thr_2: { row: { state: "none", reason: "An old error" }, savedAt: now } }),
  );
  expect(readSnapshot("thr_2", now)).toBeUndefined();
});

test("drops corrupt entries cleanly without throwing", () => {
  const now = 1_700_000_000_000;
  localStorage.setItem(KEY, "{not-valid-json");
  expect(readSnapshot("thr_1", now)).toBeUndefined();

  localStorage.setItem(KEY, JSON.stringify({ thr_bad: { row: { state: "bogus" }, savedAt: now } }));
  expect(readSnapshot("thr_bad", now)).toBeUndefined();
});

test("a large tab update serializes its row once and retains only the newest fitting snapshots", () => {
  const now = 1_700_000_000_000;
  for (let i = 0; i < 12; i++) writeSnapshot(`thr_${i}`, bulky("x", 10_000), now + i);

  let reads = 0;
  const placement = { ...row("large").placement, path: "y".repeat(118_000) };
  const large: ThreadChange = {
    ...row("large"),
    placement: {
      ...placement,
      get path() {
        reads++;
        return placement.path;
      },
    },
  };
  const id = 'thr_"new"';
  writeSnapshot(id, large, now + 20);
  expect(reads).toBe(1);
  const text = localStorage.getItem(KEY)!;
  expect(text.length).toBeLessThanOrEqual(200_000);
  expect(Object.keys(JSON.parse(text))).toEqual([
    id,
    "thr_11",
    "thr_10",
    "thr_9",
    "thr_8",
    "thr_7",
    "thr_6",
    "thr_5",
  ]);
  expect(readSnapshot("thr_4", now + 21)).toBeUndefined();

  writeSnapshot("thr_more", row("next"), now + 22);
  expect(reads).toBe(1);
  window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
  expect(readSnapshot(id, now + 23)).toEqual({ ...row("large"), placement });
  writeSnapshot("thr_huge", bulky("z", 200_000), now + 24);
  expect(localStorage.getItem(KEY)).toBe("{}");
  expect(readSnapshot(id, now + 25)).toBeUndefined();
});
