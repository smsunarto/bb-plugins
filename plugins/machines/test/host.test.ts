import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createMachine, readDisk } from "../src/host/host.ts";
import { Paced } from "../src/host/paced.ts";
import type { SystemReader } from "../src/host/reader.ts";

describe("a paced read", () => {
  test("runs as often as asked while it is cheap, and gives the last value in between", async () => {
    let reads = 0;
    const paced = new Paced(
      () => ++reads,
      0.001,
      () => reads * 5,
    );
    expect(await paced.get(0, 10_000)).toBe(1);
    expect(await paced.get(9_999, 10_000)).toBe(1);
    expect(await paced.get(10_000, 10_000)).toBe(2);
    expect(paced.readAt).toBe(10_000);
  });

  test("waits longer by itself where it costs more", async () => {
    let reads = 0;
    // 50 ms each at a thousandth of a core is once in 50 seconds.
    const paced = new Paced(
      () => ++reads,
      0.001,
      () => reads * 50,
    );
    for (let at = 0; at <= 600_000; at += 5_000) await paced.get(at, 10_000);
    expect(reads).toBe(13);
  });

  test("a failed read is tried again at the next call", async () => {
    let fails = true;
    const paced = new Paced(
      () => {
        if (fails) throw new Error("no");
        return "value";
      },
      0.001,
      () => 0,
    );
    await expect(paced.get(0, 10_000)).rejects.toThrow("no");
    fails = false;
    expect(await paced.get(1, 10_000)).toBe("value");
  });
});

/** A machine on a clock of its own. */
function start(more: Partial<SystemReader> = {}, disk = async () => ({ used: 1, total: 2 })) {
  const clock = { at: 0 };
  const log: string[] = [];
  let hasBefore = false;
  const reader: SystemReader = {
    cores: 8,
    cost: () => 0,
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
      return [];
    },
    ...more,
  };
  const sample = createMachine({
    reader,
    disk,
    now: () => clock.at,
    sleep: async (ms) => void (clock.at += ms),
  });
  return {
    clock,
    log,
    sample: (looking = false) => sample({ looking, folders: [] }, "/data"),
  };
}

describe("a sample", () => {
  test("has a real CPU share the first time, from a window of its own", async () => {
    const { sample, log } = start();
    expect(await sample()).toMatchObject({ cpu: 0.5, cores: 8, disk: { used: 1, total: 2 } });
    expect(log).toEqual(["forget", "numbers@0", "top@0", "numbers@1000", "top@1000"]);
  });

  test("scans processes once a minute at rest, and every ten seconds for someone who looks", async () => {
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
    expect(await run(12, 5_000, true)).toBe(6);
  });

  test("starts over after a night asleep, so the night is not averaged into now", async () => {
    const { sample, clock, log } = start();
    await sample();
    clock.at += 8 * 3_600_000;
    log.length = 0;
    expect(await sample()).toMatchObject({ cpu: 0.5 });
    expect(log.slice(0, 2)).toEqual(["forget", "numbers@28801000"]);
  });

  test("is shared by two callers at once", async () => {
    const { sample, log } = start();
    const [one, two] = await Promise.all([sample(), sample()]);
    expect(one).toBe(two);
    expect(log.filter((line) => line === "forget")).toHaveLength(1);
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
