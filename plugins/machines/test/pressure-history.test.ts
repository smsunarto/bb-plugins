import { describe, expect, test } from "vite-plus/test";
import { History } from "../src/server/lib/history.ts";
import { PressureWatch } from "../src/server/lib/pressure.ts";
import { duration } from "../src/shared/format.ts";
import type { Reading } from "../src/shared/contract.ts";
import type { HostSample } from "../src/shared/host-contract.ts";
import { HISTORY_STEP_MS, HISTORY_STEPS } from "../src/shared/limits.ts";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const MB = 1024 * 1024;

interface Load {
  cpu?: number | null;
  memory?: number;
  swap?: number | null;
  critical?: boolean;
}
const readingOf = (at: number, { cpu = 0.1, memory = 0.5 }: Load): Reading => ({
  at,
  cores: 8,
  cpu,
  memory: { used: memory * 1000, total: 1000 },
  disk: null,
  gpu: null,
  gpuNote: null,
});

/** Feeds a machine one reading every 30 seconds and says when what is shown changed. */
function watch() {
  const pressure = new PressureWatch();
  let at = 0;
  let shown: string | null = null;
  return {
    wait: (ms: number) => void (at += ms),
    run(load: Load, minutes: number) {
      const changes: [minute: number, shown: string | null][] = [];
      const start = at;
      while (at < start + minutes * MINUTE) {
        at += 30 * SECOND;
        const sample = { swapInPerSecond: load.swap ?? 0, memoryCritical: load.critical ?? null };
        const next = pressure.update(readingOf(at, load), sample as HostSample);
        if (next !== shown) changes.push([(at - start) / MINUTE, next]);
        shown = next;
      }
      return changes;
    },
  };
}

describe("amber", () => {
  test("a build that fills the CPU for two minutes never shows", () => {
    const { run } = watch();
    expect(run({ cpu: 1 }, 2)).toEqual([]);
    expect(run({ cpu: 0.1 }, 2)).toEqual([]);
    expect(run({ cpu: 1 }, 2)).toEqual([]);
  });

  test("a CPU full for minutes shows once, and goes once it is clearly over", () => {
    const { run } = watch();
    expect(run({ cpu: 0.99 }, 10)).toEqual([[3.5, "cpu"]]);
    // Neither full nor calm: it stays as it was.
    expect(run({ cpu: 0.9 }, 10)).toEqual([]);
    expect(run({ cpu: 0.3 }, 10)).toEqual([[1.5, null]]);
  });

  test("a CPU that goes up and down around the limit does not make it blink", () => {
    const { run } = watch();
    run({ cpu: 0.99 }, 5);
    const changes = Array.from({ length: 20 }, (_, index) =>
      run({ cpu: index % 2 ? 0.99 : 0.8 }, 0.5),
    );
    expect(changes.flat()).toEqual([]);
  });

  test("memory nearly gone shows after a minute, and full caches never do", () => {
    const { run } = watch();
    expect(run({ memory: 0.9 }, 30)).toEqual([]);
    expect(run({ memory: 0.95 }, 5)).toEqual([[1.5, "memory"]]);
    expect(run({ memory: 0.92 }, 5)).toEqual([]);
    expect(run({ memory: 0.7 }, 5)).toEqual([[2.5, null]]);
  });

  test("so does memory that macOS itself calls critical", () => {
    expect(watch().run({ memory: 0.6, critical: true }, 3)).toEqual([[1.5, "memory"]]);
  });

  test("swapping counts what is read back, when it goes on", () => {
    const { run } = watch();
    expect(run({ swap: 100 * MB }, 1.5)).toEqual([]);
    expect(run({ swap: 0 }, 1)).toEqual([]);
    expect(run({ swap: 20 * MB }, 4)).toEqual([[2.5, "swap"]]);
    expect(run({ swap: 0 }, 4)).toEqual([[2.5, null]]);
  });

  test("a machine that slept between two full readings was not full all night", () => {
    const { run, wait } = watch();
    run({ cpu: 1 }, 2);
    wait(8 * 60 * MINUTE);
    expect(run({ cpu: 1 }, 2)).toEqual([]);
  });

  test("one that was short before a long silence is judged anew after it", () => {
    const { run, wait } = watch();
    run({ memory: 0.95 }, 3);
    wait(60 * MINUTE);
    // 92% is where a shortage neither begins nor ends.
    expect(run({ memory: 0.92 }, 3)).toEqual([[0.5, null]]);
  });
});

test("ages round to the whole unit they are nearest below", () => {
  expect([0, 59_400, 59_500, 119_000, 59.9 * MINUTE, 47 * 60 * MINUTE].map(duration)).toEqual([
    "1s",
    "59s",
    "1m",
    "1m",
    "59m",
    "47h",
  ]);
});

describe("the last hour", () => {
  const T0 = 1_000 * HISTORY_STEP_MS;
  const cpuOf = (history: History, now: number) => history.lines(now).cpu;

  test("holds an hour in even steps, and never more", () => {
    const history = new History();
    for (let at = T0; at <= T0 + 300 * MINUTE; at += 5 * SECOND)
      history.add(readingOf(at, { cpu: at > T0 + 270 * MINUTE ? 0.8 : 0.2 }));
    const line = cpuOf(history, T0 + 300 * MINUTE);
    expect(line).toHaveLength(HISTORY_STEPS);
    expect([line[0], line[58], line[62], line.at(-1)]).toEqual([0.2, 0.2, 0.8, 0.8]);
    expect((history as unknown as { steps: Map<number, unknown> }).steps.size).toBe(HISTORY_STEPS);
  });

  test("a reading counts for the time it covers, so looking often changes nothing", () => {
    const history = new History();
    history.add(readingOf(T0, { cpu: 0 }));
    history.add(readingOf(T0 + 25 * SECOND, { cpu: 0.2 }));
    history.add(readingOf(T0 + 30 * SECOND, { cpu: 0.8 }));
    expect(cpuOf(history, T0 + 30 * SECOND).filter((share) => share !== null)[1]).toBeCloseTo(
      (0.2 * 25 + 0.8 * 5) / 30,
      3,
    );
  });

  test("time without readings stays empty, and moves on for a machine that is away", () => {
    const history = new History();
    history.add(readingOf(T0, {}));
    history.add(readingOf(T0 + 30 * SECOND, {}));
    history.add(readingOf(T0 + 10 * MINUTE, {}));
    const line = cpuOf(history, T0 + 10 * MINUTE);
    expect(line.filter((share) => share !== null)).toHaveLength(3);
    expect(line.slice(-19, -1).every((share) => share === null)).toBe(true);
    const later = cpuOf(history, T0 + 40 * MINUTE);
    expect(later.slice(-60).every((share) => share === null)).toBe(true);
    expect(cpuOf(history, T0 + 100 * MINUTE).every((share) => share === null)).toBe(true);
  });

  test("what a machine does not tell is a gap, not zero", () => {
    const history = new History();
    history.add(readingOf(T0, { cpu: null }));
    expect(history.lines(T0).cpu.at(-1)).toBeNull();
    expect(history.lines(T0).memory.at(-1)).toBe(0.5);
  });
});
