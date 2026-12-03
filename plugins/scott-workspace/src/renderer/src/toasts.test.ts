// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/toasts.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TOAST_MS } from "../../shared/toasts";
import {
  closeToast,
  dismissToast,
  getUI,
  invalidateToastUndo,
  setToastsPaused,
  setUI,
  toast,
} from "./store";

beforeEach(() => setUI({ toasts: [] }));

describe("toast feedback", () => {
  it("keeps at most three recent notifications", () => {
    for (const message of ["one", "two", "three", "four"]) toast(message);
    expect(getUI().toasts.map((t) => t.msg)).toEqual(["two", "three", "four"]);
  });

  it("brings back a notice about kept text that the limit pushed out, once a toast leaves (BBP-291 review 2)", () => {
    const run = () => undefined;
    for (const n of [1, 2, 3, 4])
      toast(
        "Kept",
        false,
        "error",
        { label: "Copy text", run },
        { key: `d${n}`, text: `draft ${n}` },
      );
    expect(getUI().toasts.map((t) => t.about?.text)).toEqual(["draft 2", "draft 3", "draft 4"]);
    dismissToast(getUI().toasts[0].id);
    expect(getUI().toasts.map((t) => t.about?.text)).toEqual(["draft 3", "draft 4", "draft 1"]);
  });

  it("dismisses only the requested notification", () => {
    toast("first");
    toast("second");
    dismissToast(getUI().toasts[0].id);
    expect(getUI().toasts.map((t) => t.msg)).toEqual(["second"]);
  });

  it("removes stale Undo actions when another operation takes over", () => {
    toast("Deleted session", () => undefined);
    invalidateToastUndo();
    toast("Scheduled task", () => undefined);
    expect(getUI().toasts.map((t) => t.undoable)).toEqual([false, true]);
  });

  it("shows the same words once while they are still up, newest first, instead of stacking copies", () => {
    toast("Nothing to undo");
    toast("Saved");
    const id = getUI().toasts[0].id;
    toast("Nothing to undo");
    toast("Nothing to undo");
    expect(getUI().toasts.map((t) => t.msg)).toEqual(["Saved", "Nothing to undo"]);
    expect(getUI().toasts[1].id).toBe(id);
    toast("Nothing to undo", false, "error");
    expect(getUI().toasts.map((t) => t.tone)).toEqual(["info", "info", "error"]);
  });

  it("keeps error feedback distinct from successful completion", () => {
    toast("Could not save", false, "error");
    toast("Undone", false, "success");
    expect(getUI().toasts.map((t) => t.tone)).toEqual(["error", "success"]);
  });
});

describe("toast auto-dismiss", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    setToastsPaused(false);
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });
  const messages = () => getUI().toasts.map((t) => t.msg);

  it("removes an ordinary toast after about 4 s, with its exit animation", () => {
    toast("Link copied", false, "success");
    vi.advanceTimersByTime(3999);
    expect(getUI().toasts[0].leaving).toBeFalsy();
    vi.advanceTimersByTime(1);
    expect(getUI().toasts[0].leaving).toBe(true);
    vi.advanceTimersByTime(TOAST_MS.exit);
    expect(messages()).toEqual([]);
  });

  it("keeps an error up for about 8 s", () => {
    toast("Voice input failed: no microphone", false, "error");
    vi.advanceTimersByTime(7000);
    expect(messages()).toHaveLength(1);
    vi.advanceTimersByTime(1000 + TOAST_MS.exit);
    expect(messages()).toEqual([]);
  });

  it("keeps an Undo toast a little longer, but it still goes", () => {
    toast("Deleted session", () => undefined);
    vi.advanceTimersByTime(5000);
    expect(messages()).toHaveLength(1);
    vi.advanceTimersByTime(1000 + TOAST_MS.exit);
    expect(messages()).toEqual([]);
  });

  it("pauses while hovered and resumes when the pointer leaves", () => {
    toast("Saved");
    vi.advanceTimersByTime(2000);
    setToastsPaused(true);
    vi.advanceTimersByTime(20000);
    expect(messages()).toEqual(["Saved"]);
    setToastsPaused(false);
    vi.advanceTimersByTime(2000 + TOAST_MS.exit);
    expect(messages()).toEqual([]);
  });

  it("restarts the countdown when the same words come again", () => {
    toast("Nothing to undo");
    vi.advanceTimersByTime(3000);
    toast("Nothing to undo");
    vi.advanceTimersByTime(3000);
    expect(messages()).toEqual(["Nothing to undo"]);
    vi.advanceTimersByTime(2000);
    expect(messages()).toEqual([]);
  });

  it("dismisses manually at once and never fires the old timer", () => {
    toast("first");
    toast("second");
    closeToast(getUI().toasts[0].id);
    vi.advanceTimersByTime(TOAST_MS.exit);
    expect(messages()).toEqual(["second"]);
    vi.advanceTimersByTime(4000);
    expect(messages()).toEqual([]);
  });
});
