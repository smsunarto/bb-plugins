import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, jest } from "bun:test";
import { SnoozeUndos, UNDO_WINDOW_MS } from "../lib/snooze-undos.ts";

const wrote = Promise.resolve(true);
const refused = Promise.resolve(false);
const noop = () => {};

describe("SnoozeUndos", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  // bb's toast X and its notification center close a toast without Sonner's
  // callbacks, so nothing tells the ledger. Its window still ends.
  it("withdraws an Undo when its window ends, whatever happened to its toast", () => {
    const undos = new SnoozeUndos();
    const expired: string[] = [];
    const dismissed = undos.add("a", ["a"], wrote, () => expired.push("a"));
    const later = ["b", "c", "d"].map((id) => undos.add(id, [id], wrote, () => expired.push(id)));
    jest.advanceTimersByTime(UNDO_WINDOW_MS - 1);
    assert.deepEqual(expired, []);
    jest.advanceTimersByTime(1);
    assert.equal(dismissed.undo(), null);
    for (const undo of later) assert.equal(undo.undo(), null);
    assert.deepEqual(expired, ["a", "b", "c", "d"]);
  });

  it("takes an Undo once, and closes no toast for it afterwards", async () => {
    const undos = new SnoozeUndos();
    let expired = 0;
    const undo = undos.add("a", ["a"], wrote, () => expired++);
    assert.equal(await undo.undo()?.(), true);
    assert.equal(undo.undo(), null);
    jest.advanceTimersByTime(UNDO_WINDOW_MS);
    assert.equal(expired, 0);
  });

  it("withdraws the Undo of a toast a re-snooze replaces and leaves the new toast alone", () => {
    const undos = new SnoozeUndos();
    const expired: string[] = [];
    const first = undos.add("a", ["a"], wrote, () => expired.push("first"));
    jest.advanceTimersByTime(1);
    undos.add("a", ["a"], wrote, () => expired.push("second"));
    assert.equal(first.undo(), null);
    assert.equal(first.fail(), false, "a late failure leaves the newer toast alone");
    jest.advanceTimersByTime(UNDO_WINDOW_MS);
    assert.deepEqual(expired, ["second"]);
  });

  it("withdraws the Undo of a snooze that failed, and lets its toast say why", () => {
    const undos = new SnoozeUndos();
    let expired = 0;
    const undo = undos.add("a", ["a"], refused, () => expired++);
    assert.equal(undo.fail(), true);
    assert.equal(undo.undo(), null);
    jest.advanceTimersByTime(UNDO_WINDOW_MS);
    assert.equal(expired, 0, "the error toast stays");
  });

  it("yields to an overlapping later snooze that wrote, even once its toast is gone", async () => {
    const undos = new SnoozeUndos();
    const child = undos.add("child", ["child"], wrote, noop);
    // The parent's toast was closed and its thread re-snoozed elsewhere.
    undos.add("parent", ["parent", "child"], wrote, noop);
    undos.add("parent", ["parent"], refused, noop);
    assert.equal(await child.undo()?.(), false);
  });

  it("wakes unless an overlapping later snooze wrote", async () => {
    const undos = new SnoozeUndos();
    const child = undos.add("child", ["child"], wrote, noop);
    undos.add("parent", ["parent", "child"], refused, noop);
    undos.add("other", ["other"], wrote, noop);
    assert.equal(await child.undo()?.(), true);
  });

  it("wakes nothing when its own snooze did not write", async () => {
    const undos = new SnoozeUndos();
    assert.equal(await undos.add("a", ["a"], refused, noop).undo()?.(), false);
  });

  it("ignores snoozes clicked after the Undo", async () => {
    const undos = new SnoozeUndos();
    const child = undos.add("child", ["child"], wrote, noop);
    const canWake = child.undo();
    undos.add("parent", ["parent", "child"], wrote, noop);
    assert.equal(await canWake?.(), true);
  });

  // A write slower than the window: a re-snooze after it must still replace
  // the first toast, or the first write's late failure takes the newer over.
  it("keeps a snooze past its window until its write answers", async () => {
    const undos = new SnoozeUndos();
    let answer!: (wrote: boolean) => void;
    const first = undos.add(
      "a",
      ["a"],
      new Promise<boolean>((resolve) => (answer = resolve)),
      noop,
    );
    jest.advanceTimersByTime(UNDO_WINDOW_MS + 1);
    await Promise.resolve();
    const second = undos.add("a", ["a"], wrote, noop);
    answer(false);
    assert.equal(first.fail(), false, "the first toast is no longer the newest");
    assert.equal(await second.undo()?.(), true);
  });

  it("forgets a snooze once its window has ended and its write answered", async () => {
    const undos = new SnoozeUndos();
    undos.add("a", ["a"], wrote, noop);
    jest.advanceTimersByTime(UNDO_WINDOW_MS);
    await Promise.resolve();
    // Nothing is left to replace, so the new toast's failure may say why.
    assert.equal(undos.add("a", ["a"], refused, noop).fail(), true);
  });

  // bb's Toaster outlives the sidebar, so a toast's Undo would otherwise act
  // on a ledger that no longer knows the later snoozes.
  it("withdraws every open Undo and closes its toast on dispose", () => {
    const undos = new SnoozeUndos();
    const closed: string[] = [];
    const child = undos.add("child", ["child"], wrote, () => closed.push("child"));
    const parent = undos.add("parent", ["parent", "child"], wrote, () => closed.push("parent"));
    assert.ok(parent.undo());
    undos.dispose();
    assert.deepEqual(closed, ["child"], "a taken Undo's toast is already gone");
    assert.equal(child.undo(), null);
    assert.equal(child.fail(), false, "a late failure takes no toast over");
    jest.advanceTimersByTime(UNDO_WINDOW_MS);
    assert.deepEqual(closed, ["child"]);
  });
});
