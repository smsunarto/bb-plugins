import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import {
  canPark,
  formatWakeTime,
  nextWakeDelayMs,
  predictLifecycleRows,
  resolveShelf,
  snoozeUntilTomorrow,
  snoozeWakeLabel,
  MAX_TIMEOUT_MS,
  type ThreadActivitySignals,
  type ThreadLifecycleRow,
} from "../lib/lifecycle.ts";

const quiet: ThreadActivitySignals = {
  hasPendingInteraction: false,
  isWorking: false,
  latestAttentionAt: 0,
};

const row = (
  snooze: Omit<ThreadLifecycleRow, "threadId"> & { threadId?: string },
): ThreadLifecycleRow => ({ threadId: "thr_1", ...snooze });

describe("canPark", () => {
  it("refuses while the agent is blocked on the user", () => {
    assert.equal(canPark({ ...quiet, hasPendingInteraction: true }), false);
  });

  // The trap this whole feature has to avoid: bb has more kinds of live work
  // than a session status, and parking any of them hides running work.
  it("refuses while any work is running", () => {
    assert.equal(canPark({ ...quiet, isWorking: true }), false);
  });

  it("allows a quiet thread", () => {
    assert.equal(canPark(quiet), true);
  });
});

describe("resolveShelf", () => {
  it("keeps an unparked thread active", () => {
    assert.equal(resolveShelf(undefined, quiet, 1_000), "active");
  });

  it("keeps a snoozed thread hidden until its wake time", () => {
    assert.equal(
      resolveShelf(row({ snoozedUntil: 2_000, snoozedAt: 500 }), quiet, 1_000),
      "snoozed",
    );
  });

  it("wakes a snoozed thread when the timer elapses", () => {
    assert.equal(resolveShelf(row({ snoozedUntil: 900, snoozedAt: 500 }), quiet, 1_000), "active");
  });

  // "Something happened" wakes it early — otherwise snooze hides the exact
  // thing the user needed to see.
  it("wakes a snoozed thread early when it raises its hand", () => {
    assert.equal(
      resolveShelf(
        row({ snoozedUntil: 5_000, snoozedAt: 500 }),
        { ...quiet, hasPendingInteraction: true },
        1_000,
      ),
      "active",
    );
    assert.equal(
      resolveShelf(
        row({ snoozedUntil: 5_000, snoozedAt: 500 }),
        { ...quiet, latestAttentionAt: 800 },
        1_000,
      ),
      "active",
    );
  });

  it("does not wake on activity that predates the snooze", () => {
    assert.equal(
      resolveShelf(
        row({ snoozedUntil: 5_000, snoozedAt: 900 }),
        { ...quiet, latestAttentionAt: 800 },
        1_000,
      ),
      "snoozed",
    );
  });
});

describe("predictLifecycleRows", () => {
  const stored = [
    row({ threadId: "parent", snoozedUntil: 9_000, snoozedAt: 500 }),
    row({ threadId: "other", snoozedUntil: 7_000, snoozedAt: 400 }),
  ];

  it("parks the whole family and leaves other rows alone", () => {
    assert.deepEqual(
      predictLifecycleRows(stored, {
        threadIds: ["parent", "child"],
        snooze: { snoozedUntil: 20_000, snoozedAt: 1_000 },
      }),
      [
        row({ threadId: "other", snoozedUntil: 7_000, snoozedAt: 400 }),
        row({ threadId: "parent", snoozedUntil: 20_000, snoozedAt: 1_000 }),
        row({ threadId: "child", snoozedUntil: 20_000, snoozedAt: 1_000 }),
      ],
    );
  });

  it("wakes the whole family", () => {
    assert.deepEqual(predictLifecycleRows(stored, { threadIds: ["parent"], snooze: null }), [
      row({ threadId: "other", snoozedUntil: 7_000, snoozedAt: 400 }),
    ]);
  });

  // bb replays a prediction over every newer read, so it must not touch the
  // rows it was given.
  it("leaves its input untouched", () => {
    const before = structuredClone(stored);
    predictLifecycleRows(stored, { threadIds: ["parent"], snooze: null });
    assert.deepEqual(stored, before);
  });
});

describe("snoozeWakeLabel", () => {
  it("rounds minutes up so a hidden thread never reads 0m", () => {
    assert.equal(snoozeWakeLabel(1_000 + 1, 1_000), "1m");
    assert.equal(snoozeWakeLabel(1_000 + 90_000, 1_000), "2m");
  });

  it("switches to hours and days", () => {
    assert.equal(snoozeWakeLabel(1_000 + 2 * 3_600_000, 1_000), "2h");
    assert.equal(snoozeWakeLabel(1_000 + 50 * 3_600_000, 1_000), "2d");
    assert.equal(snoozeWakeLabel(1_000 + 60 * 3_600_000, 1_000), "2d");
    assert.equal(snoozeWakeLabel(1_000 + 73 * 3_600_000, 1_000), "3d");
  });

  it("keeps hours under two days, so a tomorrow-morning snooze never reads 2d", () => {
    // Snoozed at 01:00 for tomorrow 09:00: 32 hours out.
    const now = new Date(2026, 10, 30, 1, 0).getTime();
    const wake = snoozeUntilTomorrow(new Date(now));
    assert.equal(snoozeWakeLabel(wake, now), "32h");
    assert.equal(snoozeWakeLabel(1_000 + 47.5 * 3_600_000, 1_000), "48h");
  });

  it("reads 'now' once the wake time has passed", () => {
    assert.equal(snoozeWakeLabel(500, 1_000), "now");
  });
});

describe("snoozeUntilTomorrow", () => {
  // Calendar arithmetic, not +24h: a fixed offset lands on the wrong local
  // day across a daylight-saving change.
  it("lands at 9am on the next calendar day", () => {
    const tomorrow = new Date(snoozeUntilTomorrow(new Date(2026, 0, 5, 23, 30, 0)));
    assert.equal(tomorrow.getDate(), 6);
    assert.equal(tomorrow.getHours(), 9);
    assert.equal(tomorrow.getMinutes(), 0);
  });
});

describe("formatWakeTime", () => {
  // Newer ICU puts a narrow no-break space before "AM".
  const wakeLabel = (until: Date, now: Date) =>
    formatWakeTime(until.getTime(), now, "en-US").replace(/\s/gu, " ");

  it("calls the next calendar day tomorrow", () => {
    const now = new Date(2026, 0, 5, 23, 30, 0);
    assert.equal(wakeLabel(new Date(snoozeUntilTomorrow(now)), now), "tomorrow, 9:00 AM");
  });

  it("names the weekday for any other day", () => {
    const now = new Date(2026, 0, 5, 10, 0, 0);
    assert.equal(wakeLabel(new Date(2026, 0, 8, 14, 5, 0), now), "Thu 2:05 PM");
  });
});

describe("nextWakeDelayMs", () => {
  it("arms for the soonest upcoming wake", () => {
    assert.equal(nextWakeDelayMs([5_000, 3_000, 9_000], 1_000), 2_050);
  });

  it("ignores wakes that have already passed", () => {
    assert.equal(nextWakeDelayMs([500], 1_000), null);
    assert.equal(nextWakeDelayMs([], 1_000), null);
  });

  // A far-future wake overflows setTimeout's signed 32-bit delay and fires
  // immediately, turning one snooze into a tight re-arm loop.
  it("clamps a far-future wake to the maximum timeout", () => {
    assert.equal(nextWakeDelayMs([Number.MAX_SAFE_INTEGER], 0), MAX_TIMEOUT_MS);
  });
});
