import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { createResetStore, type ResetView } from "../src/app/reset-store.ts";
import { parseForecast } from "../src/server/lib/codex-reset.ts";
import type { ResetAnswer } from "../src/shared/codex-reset-contract.ts";
import feed from "./fixtures/codex-reset-forecast.json";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-30T04:30:00Z");
const TARGET = Date.parse("2026-12-30T07:59:59.999Z");
const reading = { ...parseForecast(feed), updatedAt: START };

beforeEach(() => {
  jest.useFakeTimers({ now: START });
});
afterEach(() => {
  jest.useRealTimers();
});

/** Runs what is due in the next `ms`, and what the answers it brings set off. */
async function pass(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
}

function fakeDocument() {
  const target = new EventTarget();
  return Object.assign(target, {
    visibilityState: "visible",
    show(state: "visible" | "hidden") {
      this.visibilityState = state;
      target.dispatchEvent(new Event("visibilitychange"));
    },
  });
}

const unread = (): ResetAnswer => ({
  enabled: true,
  reading: null,
  ageMs: null,
  failed: true,
  pending: false,
});
const fresh = (): ResetAnswer => ({
  enabled: true,
  reading: { ...reading, updatedAt: Date.now() },
  ageMs: 0,
  failed: false,
  pending: false,
});

function open({
  off = false,
  visible = true,
  answer = fresh as () => ResetAnswer | Promise<ResetAnswer>,
} = {}) {
  const kept = new Map<string, string>(off ? [["usage-bar:codex-reset-off", "1"]] : []);
  const server = {
    questions: [] as { wait: boolean; retry: boolean }[],
    answer,
  };
  const store = createResetStore({
    ask: async (input) => {
      server.questions.push(input);
      return server.answer();
    },
    storage: {
      getItem: (key) => kept.get(key) ?? null,
      setItem: (key, value) => void kept.set(key, value),
      removeItem: (key) => void kept.delete(key),
    },
  });
  const document = fakeDocument();
  document.visibilityState = visible ? "visible" : "hidden";
  const stop = new AbortController();
  const drawn: string[] = [];
  store.subscribe(() => drawn.push(summary(store.getView())));
  store.start(document as unknown as Document, stop.signal);
  return { store, server, document, stop, drawn, says: () => summary(store.getView()) };
}

function summary(view: ResetView): string {
  if (view.status !== "countdown") return view.status;
  return [view.countdown.value, view.isOld && "old", view.isFailed && "failed"]
    .filter(Boolean)
    .join(", ");
}

describe("the countdown", () => {
  test("ticks at each change without asking anyone", async () => {
    const window = open();
    await pass(0);
    expect(window.says()).toBe("3h");
    // Within one asking interval, across the change from hours to minutes.
    jest.setSystemTime(TARGET - HOUR - MINUTE);
    window.document.show("visible");
    await pass(0);
    const asked = window.server.questions.length;
    window.drawn.length = 0;
    await pass(3.5 * MINUTE);
    expect([...new Set(window.drawn)]).toEqual(["59m", "58m", "57m"]);
    expect(window.server.questions).toHaveLength(asked);
  });

  test("a hidden window has no timer and asks nothing, and catches up when shown", async () => {
    const window = open();
    await pass(0);
    window.document.show("hidden");
    expect(jest.getTimerCount()).toBe(0);
    await pass(3 * HOUR);
    expect(window.server.questions).toHaveLength(1);
    expect(window.says()).toBe("3h");
    window.server.answer = () => new Promise(() => {});
    window.document.show("visible");
    // Its answer is three hours old now, and says so until the next one comes.
    expect(window.says()).toBe("29m, old");
    expect(window.server.questions).toHaveLength(2);
  });

  test("ends at its time by itself, with no new read, and after a sleep too", async () => {
    const end = async (arrive: (says: () => string) => Promise<void>) => {
      const window = open();
      await pass(0);
      expect(window.says()).toBe("3h");
      window.server.answer = () => new Promise(() => {});
      await arrive(window.says);
      expect(window.says()).toBe("none");
      window.stop.abort();
    };
    await end(async (says) => {
      await pass(TARGET - 1 - Date.now());
      expect(says()).toStartWith("1m");
      await pass(1);
    });
    jest.setSystemTime(START);
    // The clock jumps while timers stand still, and nobody hides or shows the window.
    await end(async () => {
      jest.setSystemTime(TARGET + HOUR);
      await pass(MINUTE);
    });
  });

  test("is gone as soon as a window that was in the background is shown", async () => {
    const window = open();
    await pass(0);
    window.document.show("hidden");
    window.server.answer = () => new Promise(() => {});
    await pass(TARGET + 1 - Date.now());
    window.drawn.length = 0;
    window.document.show("visible");
    expect(window.drawn).toEqual(["none"]);
  });

  test("a window opened hidden waits until it is shown", async () => {
    const window = open({ visible: false });
    await pass(HOUR);
    expect(window.server.questions).toHaveLength(0);
    window.document.show("visible");
    await pass(0);
    expect(window.server.questions).toHaveLength(1);
  });
});

describe("asking", () => {
  test("repeats just after each 5 minutes and stops with the plugin", async () => {
    const window = open();
    await pass(0);
    await pass(5 * MINUTE + 15_000);
    await pass(5 * MINUTE + 15_000);
    expect(window.server.questions).toHaveLength(3);
    window.stop.abort();
    expect(jest.getTimerCount()).toBe(0);
  });

  test("shows the kept reading, then waits for the read that has started", async () => {
    const answers = [{ ...fresh(), pending: true, ageMs: 2 * HOUR }, fresh()];
    const window = open({ answer: () => answers.shift()! as ResetAnswer });
    await pass(0);
    expect(window.server.questions.map(({ wait }) => wait)).toEqual([false, true]);
    expect(window.drawn).toEqual(["3h, old", "3h"]);
  });

  test("a late answer cannot replace a newer one", async () => {
    const window = open();
    await pass(0);
    const answers: ((answer: ResetAnswer) => void)[] = [];
    window.server.answer = () => new Promise((resolve) => answers.push(resolve));
    void window.store.refresh();
    void window.store.refresh();
    const answer = (chance24h: number): ResetAnswer => ({
      enabled: true,
      reading: { ...reading, chance24h },
      ageMs: 0,
      failed: false,
      pending: false,
    });
    answers[1]!(answer(80));
    await pass(0);
    answers[0]!(answer(10));
    await pass(0);
    expect(window.store.getView()).toMatchObject({ reading: { chance24h: 80 } });
  });
});

describe("loading and failure", () => {
  test("shows nothing until the first answer, then the countdown once", async () => {
    const window = open();
    expect(window.says()).toBe("none");
    await pass(0);
    expect(window.drawn).toEqual(["3h"]);
  });

  test("stays absent through polls that bring no countdown, and draws nothing again", async () => {
    const offline = () => Promise.reject(new Error("offline"));
    const quiet = () => ({ ...unread(), reading: { ...reading, promise: null } }) as ResetAnswer;
    for (const answer of [unread, offline, quiet]) {
      const window = open({ answer });
      await pass(0);
      await pass(6 * MINUTE);
      expect(window.server.questions.length).toBeGreaterThan(1);
      expect([window.says(), window.drawn]).toEqual(["none", []]);
      window.stop.abort();
    }
  });

  test("a known countdown stays while a newer read runs and fails, and ends at its time", async () => {
    const window = open();
    await pass(0);
    window.drawn.length = 0;
    const answers = [{ ...unread(), failed: false, pending: true }, unread()];
    window.server.answer = () => answers.shift() ?? unread();
    void window.store.refresh();
    await pass(0);
    // Two answers without a reading, as from a server that lost its own.
    expect(answers).toHaveLength(0);
    expect(window.drawn).toEqual(["3h", "3h, failed"]);
    await pass(TARGET - Date.now());
    expect(window.says()).toBe("none");
  });

  test("a new reading without the promise ends the countdown at once", async () => {
    for (const change of [{ promise: null }, { lastResetAt: START - MINUTE }]) {
      const window = open();
      await pass(0);
      expect(window.says()).toBe("3h");
      window.server.answer = () =>
        ({ ...fresh(), reading: { ...reading, ...change } }) as ResetAnswer;
      await window.store.refresh();
      expect(window.says()).toBe("none");
      window.stop.abort();
    }
  });

  test("a reading turns old by itself after an hour of failures", async () => {
    const window = open();
    await pass(0);
    window.server.answer = () => Promise.reject(new Error("offline"));
    for (let minute = 0; minute < 59; minute++) await pass(MINUTE);
    expect(window.says()).toBe("2h, failed");
    await pass(MINUTE + 10);
    expect(window.says()).toBe("2h, old, failed");
  });

  test("asks a bb server that does not answer every 30 seconds, but not when turned off", async () => {
    const asked = async (off: boolean) => {
      const window = open({ off, answer: () => Promise.reject(new Error("offline")) });
      await pass(0);
      for (let step = 0; step < 8; step++) await pass(30_000);
      expect(window.says()).toBe(off ? "off" : "none");
      const count = window.server.questions.length;
      window.stop.abort();
      return count;
    };
    expect([await asked(false), await asked(true)]).toEqual([9, 1]);
  });

  test("Retry asks past the server's pause", async () => {
    const window = open();
    await pass(0);
    await window.store.retry();
    expect(window.server.questions.at(-1)).toEqual({ wait: true, retry: true });
  });
});

test("turned off, the chip is gone from the start and comes back when turned on", async () => {
  const window = open({ off: true, answer: () => ({ enabled: false }) });
  expect(window.says()).toBe("off");
  await pass(0);
  expect([window.says(), window.drawn]).toEqual(["off", []]);
  window.server.answer = fresh;
  await window.store.refresh();
  expect(window.says()).toBe("3h");
  window.server.answer = () => ({ enabled: false });
  await window.store.refresh();
  expect(window.says()).toBe("off");
});
