import { describe, expect, test } from "vite-plus/test";
import { setTimeout as sleep } from "node:timers/promises";
import { createMachine } from "../src/host/host.ts";
import { MacReader } from "../src/host/macos.ts";
import { LONGEST_WINDOW_MS, type SystemReader } from "../src/host/reader.ts";

/** A machine on a clock of its own. */
function start(more: Partial<SystemReader> = {}, disk = async () => ({ used: 1, total: 2 })) {
  const clock = { at: 0 };
  const log: string[] = [];
  let hasBefore = false;
  let scannedAt = -Infinity;
  const reader: SystemReader = {
    cores: 8,
    async numbers() {
      const cpu = hasBefore ? 0.5 : null;
      hasBefore = true;
      log.push(`numbers@${clock.at}`);
      return {
        cpu,
        memory: null,
        gpu: null,
        gpuNote: null,
        swapInPerSecond: null,
        memoryCritical: null,
      };
    },
    forget() {
      hasBefore = false;
      log.push("forget");
    },
    async top() {
      log.push(`top@${clock.at}`);
      scannedAt = clock.at;
      return [];
    },
    canCompare: (at) => at - scannedAt <= LONGEST_WINDOW_MS,
    ...more,
  };
  const sample = createMachine({
    reader,
    disk,
    now: () => clock.at,
    // Two waits at the same time pass together.
    sleep: async (ms) => {
      const end = clock.at + ms;
      await Promise.resolve();
      clock.at = Math.max(clock.at, end);
    },
  });
  return {
    clock,
    log,
    sample: (looking = false, fresh = false) => sample({ looking, fresh, folders: [] }, "/data"),
  };
}

describe("a sample", () => {
  test("Retry after a long gap starts a failing GPU tool once, not twice", async () => {
    const calls: string[] = [];
    const run = async (command: string) => {
      calls.push(command.split("/").at(-1)!);
      if (command.endsWith("ioreg")) throw new Error("ioreg failed");
      return "";
    };
    const mac = new MacReader(run, 1, 501);
    const { sample, clock } = start({
      numbers: (at, everyMs) => mac.numbers(at, everyMs),
      forget: () => mac.forget(),
    });
    await sample();
    clock.at += 100_000;
    calls.length = 0;
    expect((await sample(true, true)).gpuNote).toBe("Not readable");
    expect(calls.filter((tool) => tool === "ioreg")).toHaveLength(1);
  });

  test("Retry does not take a reading that began without it", async () => {
    const waiting: ((fails: boolean) => void)[] = [];
    const top = () =>
      new Promise<never[]>((resolve, reject) =>
        waiting.push((fails) => (fails ? reject(new Error("old")) : resolve([]))),
      );
    const { sample } = start({ top });
    const first = sample();
    const answer = async (fails: boolean) => {
      while (waiting.length === 0) await sleep(1);
      waiting.shift()!(fails);
    };
    const retried = sample(false, true);
    await answer(true);
    expect((await first).topProblem).toBe("old");
    await answer(false);
    await answer(false);
    expect((await retried).topProblem).toBeNull();
  });
});
