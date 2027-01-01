import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vite-plus/test";
import { SnoozeUndos, UNDO_WINDOW_MS } from "../lib/snooze-undos.ts";

const wrote = Promise.resolve(true);

describe("SnoozeUndos", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  // bb's toast X and its notification center close a toast without Sonner's
  // callbacks, so nothing tells the ledger. Its window still ends.
  it("withdraws an Undo when its window ends, whatever happened to its toast", () => {
    const undos = new SnoozeUndos();
    const expired: string[] = [];
    const dismissed = undos.add("a", ["a"], wrote, () => expired.push("a"));
    const later = ["b", "c", "d"].map((id) => undos.add(id, [id], wrote, () => expired.push(id)));
    vi.advanceTimersByTime(UNDO_WINDOW_MS - 1);
    assert.deepEqual(expired, []);
    vi.advanceTimersByTime(1);
    assert.equal(dismissed.undo(), null);
    for (const undo of later) assert.equal(undo.undo(), null);
    assert.deepEqual(expired, ["a", "b", "c", "d"]);
  });
});
