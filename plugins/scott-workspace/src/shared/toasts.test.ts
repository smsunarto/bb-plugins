// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/toasts.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createToastTimers, TOAST_MS, toastDuration } from "./toasts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("toastDuration", () => {
  it("gives ordinary toasts about 4 s, actions 6 s, and errors 8 s", () => {
    expect(toastDuration("info", false)).toBe(4000);
    expect(toastDuration("success", false)).toBe(4000);
    expect(toastDuration("info", true)).toBe(6000);
    expect(toastDuration("error", false)).toBe(8000);
    expect(toastDuration("error", true)).toBe(8000);
  });
});

describe("createToastTimers", () => {
  it("expires a toast after its duration", () => {
    const expired: number[] = [];
    const timers = createToastTimers((id) => expired.push(id));
    timers.start(1, 4000);
    vi.advanceTimersByTime(3999);
    expect(expired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(expired).toEqual([1]);
    vi.advanceTimersByTime(TOAST_MS.ceiling);
    expect(expired).toEqual([1]);
  });

  it("freezes while paused and resumes with the time that was left", () => {
    const expired: number[] = [];
    const timers = createToastTimers((id) => expired.push(id));
    timers.start(1, 4000);
    vi.advanceTimersByTime(3000);
    timers.setPaused(true);
    vi.advanceTimersByTime(10000);
    expect(expired).toEqual([]);
    timers.setPaused(false);
    vi.advanceTimersByTime(999);
    expect(expired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(expired).toEqual([1]);
  });

  it("starts toasts that arrive during a pause frozen", () => {
    const expired: number[] = [];
    const timers = createToastTimers((id) => expired.push(id));
    timers.setPaused(true);
    timers.start(2, 4000);
    vi.advanceTimersByTime(5000);
    expect(expired).toEqual([]);
    timers.setPaused(false);
    vi.advanceTimersByTime(4000);
    expect(expired).toEqual([2]);
  });

  it("still dismisses after the ceiling when a pause never ends", () => {
    const expired: number[] = [];
    const timers = createToastTimers((id) => expired.push(id));
    timers.start(1, 6000);
    timers.setPaused(true);
    vi.advanceTimersByTime(TOAST_MS.ceiling - 1);
    expect(expired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(expired).toEqual([1]);
  });

  it("never fires for a toast that was cleared", () => {
    const expired: number[] = [];
    const timers = createToastTimers((id) => expired.push(id));
    timers.start(1, 4000);
    timers.clear(1);
    vi.advanceTimersByTime(TOAST_MS.ceiling * 2);
    expect(expired).toEqual([]);
  });
});
