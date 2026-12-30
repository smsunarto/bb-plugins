import { describe, expect, test } from "bun:test";
import {
  folderOf,
  MacReader,
  parseGpu,
  parseLsof,
  parseMemory,
  parsePs,
  type Run,
} from "../src/host/macos.ts";
import { IOREG, IOREG_AMD, LSOF, PS, SYSCTL_CALM, SYSCTL_SHORT } from "./fixtures/macos.ts";

const GB = 1024 ** 3;

describe("what macOS's tools print", () => {
  test("memory is what macOS says programs can still get, not what is free", () => {
    const calm = parseMemory(SYSCTL_CALM);
    expect(calm.memory!.total).toBe(32 * GB);
    expect(calm.memory!.used).toBeCloseTo(0.52 * 32 * GB, 0);
    // A level of 2 is a warning, which macOS gives long before anything is slow.
    expect(calm.memoryCritical).toBe(false);
    expect(parseMemory(SYSCTL_SHORT).memory!.used).toBeCloseTo(0.76 * 16 * GB, 0);
    expect(
      parseMemory(SYSCTL_CALM.replace("pressure_level: 2", "pressure_level: 4")),
    ).toMatchObject({ memoryCritical: true });
    expect(parseMemory("")).toEqual({ memory: null, memoryCritical: null });
    expect(parseMemory("hw.memsize: 1024\n").memory).toBeNull();
  });

  test("the GPU says how busy it is, under either name", () => {
    expect(parseGpu(IOREG)).toEqual({ gpu: 0.18, gpuNote: null });
    expect(parseGpu(IOREG_AMD).gpu).toBe(0.07);
    expect(parseGpu(IOREG + IOREG_AMD).gpu).toBe(0.18);
    expect(parseGpu("")).toEqual({ gpu: null, gpuNote: "This driver doesn’t tell" });
  });

  test("processes, with days of CPU time and names that hold spaces", () => {
    const procs = parsePs(PS);
    expect(procs).toHaveLength(9);
    expect(procs[1]).toEqual({
      pid: 87,
      ppid: 1,
      pgid: 87,
      start: "Thu Oct 8 16:11:05 2026",
      name: "logd",
      ownMs: ((24 + 2) * 3600 + 11 * 60 + 9.5) * 1000,
      endedMs: 0,
      memory: 48896 * 1024,
    });
    expect(procs.at(-1)!.name).toBe("Google Chrome Helper (Renderer)");
    expect(parsePs("  PID  PPID\n\n")).toEqual([]);
  });

  test("folders", () => {
    expect(Object.fromEntries(parseLsof(LSOF))).toEqual({
      700: "/",
      9510: "/Users/me/git/shop",
      9520: "/Users/me/git/shop",
    });
  });
});

test("a folder below a checkout counts only in one made for threads", () => {
  const folders = [
    { id: "shared", path: "/git/shop", own: false },
    { id: "tree", path: "/trees/1/shop", own: true },
    { id: "inner", path: "/trees/1/shop/inner", own: true },
  ];
  expect(folderOf("/git/shop", folders)).toBe("shared");
  expect(folderOf("/git/shop/src", folders)).toBeNull();
  expect(folderOf("/trees/1/shop/src", folders)).toBe("tree");
  expect(folderOf("/trees/1/shop/inner/src", folders)).toBe("inner");
  expect(folderOf("/trees/1/shopping", folders)).toBeNull();
});

/** Answers as the tools do, and keeps what was asked. */
function tools(answers: Partial<Record<"sysctl" | "ioreg" | "ps" | "lsof", string | Error>> = {}) {
  const calls: { tool: string; args: readonly string[] }[] = [];
  const all = { sysctl: SYSCTL_CALM, ioreg: IOREG, ps: PS, lsof: LSOF, ...answers };
  const run: Run = async (command, args) => {
    const tool = command.split("/").at(-1) as keyof typeof all;
    calls.push({ tool, args });
    const answer = all[tool];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { all, calls, run };
}
const SHOP = [{ id: "env_shop", path: "/Users/me/git/shop", own: false }];

describe("the reader", () => {
  test("puts two agents in one checkout on one line, with their builds", async () => {
    const { all, run } = tools();
    const reader = new MacReader(run, 9501);
    await reader.top(0, SHOP);
    all.ps = PS.replace("0:00.50", "0:08.50");
    const loads = await reader.top(10_000, SHOP);
    expect(loads[0]).toEqual({
      owner: { kind: "folder", id: "env_shop", agents: 2 },
      cpu: 8_000 / (10_000 * reader.cores),
      memory: (120000 + 400000 + 50000 + 110000) * 1024,
      processes: 4,
    });
    expect(loads.map(({ owner }) => (owner.kind === "other" ? owner.name : owner.id))).toContain(
      "bb",
    );
  });

  test("asks no tool for arguments or an environment, and for each folder once", async () => {
    const { calls, run } = tools();
    const reader = new MacReader(run, 9501);
    await reader.numbers(0);
    await reader.top(0, SHOP);
    await reader.top(10_000, SHOP);
    const ps = calls.filter(({ tool }) => tool === "ps");
    expect(ps).toHaveLength(2);
    // `-E` prints an environment, `args` and `command` print arguments. `-c` cuts to the bare name.
    expect(ps[0]!.args).toEqual(["-Aceo", "pid=,ppid=,pgid=,rss=,time=,lstart=,comm="]);
    // 1 and 87 are launchd and what it started; only programs that could be a thread's are asked.
    const lsof = calls.filter(({ tool }) => tool === "lsof");
    expect(lsof[0]!.args.at(-1)!.split(",")).toContain("9510");
    expect(lsof[0]!.args.at(-1)!.split(",")).not.toContain("9511");
    // The second scan asks again only about those that said nothing.
    expect(lsof).toHaveLength(1);
  });

  test("finds the thread of an agent that was seen before its folder was known", async () => {
    const { run } = tools();
    const reader = new MacReader(run, 9501);
    await reader.top(0, []);
    const loads = await reader.top(10_000, SHOP);
    expect(loads[0]!.owner).toEqual({ kind: "folder", id: "env_shop", agents: 2 });
  });

  test("still counts everything when folders can't be read", async () => {
    const { run } = tools({ lsof: new Error("lsof failed") });
    const loads = await new MacReader(run, 9501).top(0, SHOP);
    expect(loads.every(({ owner }) => owner.kind === "other")).toBe(true);
    expect(loads.reduce((sum, load) => sum + load.processes, 0)).toBe(9);
  });

  test("a tool that fails leaves out its own number only", async () => {
    const { run } = tools({ ioreg: new Error("ioreg failed") });
    const reader = new MacReader(run, 9501);
    expect(await reader.numbers(0)).toMatchObject({
      memory: { total: 32 * GB },
      gpu: null,
      gpuNote: "Not readable",
      swapInPerSecond: null,
    });
  });
});
