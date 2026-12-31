import { describe, expect, test } from "vite-plus/test";
import { execFileSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { createMachine, readDisk } from "../src/host/host.ts";
import { Held } from "../src/host/held.ts";
import { MacReader } from "../src/host/macos.ts";
import { LONGEST_WINDOW_MS, type SystemReader } from "../src/host/reader.ts";

describe("a held read", () => {
  test("runs again once it is old enough, whatever it cost, and at once when asked to", async () => {
    let reads = 0;
    const held = new Held(async () => {
      await sleep(5);
      return ++reads;
    });
    expect(await held.get(0, 10_000)).toEqual({ at: 0, value: 1 });
    expect(await held.get(9_999, 10_000)).toEqual({ at: 0, value: 1 });
    expect(await held.get(10_000, 10_000)).toEqual({ at: 10_000, value: 2 });
    expect(await held.get(10_001, 0)).toEqual({ at: 10_001, value: 3 });
  });

  test("holds a failure as long as a value, and no longer", async () => {
    let reads = 0;
    const held = new Held(() => {
      if (++reads === 1) throw new Error("no");
      return "value";
    });
    await expect(held.get(0, 10_000)).rejects.toThrow("no");
    await expect(held.get(9_999, 10_000)).rejects.toThrow("no");
    expect(reads).toBe(1);
    expect((await held.get(10_000, 10_000)).value).toBe("value");
  });
});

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
  test("has a real CPU share the first time, from a window of its own", async () => {
    const { sample, log } = start();
    expect(await sample()).toMatchObject({ cpu: 0.5, cores: 8, disk: { used: 1, total: 2 } });
    expect(log).toEqual(["forget", "numbers@0", "top@0", "numbers@1000", "top@1000"]);
  });

  test("scans processes once a minute at rest, and twice for someone who looks", async () => {
    const { sample, clock, log } = start();
    await sample();
    const tops = () => log.filter((line) => line.startsWith("top")).length;
    const run = async (steps: number, step: number, looking: boolean) => {
      const before = tops();
      for (let index = 0; index < steps; index++) {
        clock.at += step;
        await sample(looking);
      }
      return tops() - before;
    };
    expect(await run(10, 30_000, false)).toBe(5);
    expect(await run(12, 5_000, true)).toBe(2);
  });

  test("a failed scan waits a normal turn, and Retry reads at once", async () => {
    let fails = true;
    let scans = 0;
    const top = async () => {
      scans++;
      if (fails) throw new Error("ps failed");
      return [];
    };
    const { sample, clock } = start({ top });
    expect((await sample()).topProblem).toBe("ps failed");
    fails = false;
    const before = scans;
    clock.at += 5_000;
    expect((await sample(true)).topProblem).toBe("ps failed");
    expect(scans).toBe(before);
    expect((await sample(true, true)).topProblem).toBeNull();
    fails = true;
    clock.at += 60_000;
    expect((await sample()).topProblem).toBe("ps failed");
    fails = false;
    clock.at += 60_000;
    expect((await sample()).topProblem).toBeNull();
  });

  test("processes that could not be read at first show their CPU only once there is a baseline", async () => {
    for (const gap of [0, 8 * 3_600_000]) {
      let failures = 0;
      const scans: number[] = [];
      const { sample, clock } = start({
        canCompare: (at) => scans.length > 0 && at - scans.at(-1)! <= LONGEST_WINDOW_MS,
        top: async () => {
          if (failures > 0) {
            failures--;
            throw new Error("ps failed");
          }
          scans.push(clock.at);
          return [];
        },
      });
      if (gap) await sample();
      clock.at += gap;
      scans.length = gap ? scans.length : 0;
      const before = scans.length;
      failures = 1;
      // The failure stands for its whole turn, without a second try a moment later.
      expect((await sample()).topProblem).toBe("ps failed");
      clock.at += 30_000;
      expect((await sample()).topProblem).toBe("ps failed");
      expect(scans).toHaveLength(before);
      clock.at += 30_000;
      const from = clock.at;
      expect((await sample()).topProblem).toBeNull();
      expect(scans.slice(before)).toEqual([from, from + 1_000]);
    }
  });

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

  test("starts over after a night asleep, so the night is not averaged into now", async () => {
    const { sample, clock, log } = start();
    await sample();
    clock.at += 8 * 3_600_000;
    log.length = 0;
    expect(await sample()).toMatchObject({ cpu: 0.5 });
    // The processes too: a second of work must not be spread over the night.
    expect(log).toEqual([
      "forget",
      "numbers@28801000",
      "top@28801000",
      "numbers@28802000",
      "top@28802000",
    ]);
  });

  test("is shared by two callers at once", async () => {
    const { sample, log } = start();
    const [one, two] = await Promise.all([sample(), sample()]);
    expect(one).toBe(two);
    expect(log.filter((line) => line === "forget")).toHaveLength(1);
  });

  test("does not say 0 cores where the system does not tell", async () => {
    expect((await start({ cores: 0 }).sample()).cores).toBeNull();
  });

  test("still has the machine's numbers when its processes or its disk can't be read", async () => {
    const top = async () => {
      throw new Error("no");
    };
    const disk = async () => {
      throw new Error("no");
    };
    expect(await start({ top }, disk).sample()).toMatchObject({
      cpu: 0.5,
      disk: null,
      top: null,
      topProblem: "no",
    });
  });
});

test("a disk is as full as df says: space only root may use is not free", async () => {
  const { used, total } = (await readDisk("/"))!;
  const [line] = execFileSync("df", ["-Pk", "/"], { encoding: "utf8" }).split("\n").slice(1);
  const [, , dfUsed, dfFree] = line!.split(/\s+/).map(Number);
  expect(Math.abs(used / 1024 - dfUsed!)).toBeLessThan(200_000);
  expect(Math.abs((total - used) / 1024 - dfFree!)).toBeLessThan(200_000);
});
