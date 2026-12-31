import { describe, expect, test } from "vite-plus/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  folderOf,
  MacReader,
  parseGpu,
  parseLsof,
  parseMemory,
  parsePs,
  type Run,
  runTool,
} from "../src/host/macos.ts";
import { PressureWatch } from "../src/server/lib/pressure.ts";
import type { HostLoad } from "../src/shared/host-contract.ts";
import { IOREG, IOREG_AMD, LSOF, PS, SYSCTL_CALM, SYSCTL_SHORT, UID } from "./fixtures/macos.ts";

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

  test("processes of one user, with days of CPU time and names that hold spaces", () => {
    const procs = parsePs(PS, UID);
    expect(procs.map(({ pid }) => pid)).toEqual([9500, 9501, 9510, 9511, 9512, 9520, 9521, 700]);
    expect(procs.at(-1)).toEqual({
      pid: 700,
      ppid: 1,
      pgid: 700,
      start: "Thu Oct 8 17:00:00 2026",
      name: "Google Chrome Helper (Renderer)",
      ownMs: ((24 + 2) * 3600 + 44 * 60 + 1.75) * 1000,
      endedMs: 0,
      memory: 800000 * 1024,
    });
    expect(parsePs("  UID  PID  PPID\n\n", UID)).toEqual([]);
  });

  test("folders", () => {
    expect(Object.fromEntries(parseLsof(LSOF))).toEqual({
      700: "/",
      9511: "/Users/me/git/shop",
      9521: "/Users/me/git/shop",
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
  return {
    all,
    calls,
    count: (name: string) => calls.filter(({ tool }) => tool === name).length,
    reader: new MacReader(run, 9501, UID),
  };
}
const SHOP = { id: "env_shop", path: "/Users/me/git/shop", own: false };
const API = { id: "env_api", path: "/Users/me/git/api", own: false };
const nameOf = ({ owner }: HostLoad) => (owner.kind === "other" ? owner.name : owner.id);

/** bb's daemon and worker, and what else `rows` say: pid, parent, group, name. */
const psOf = (...rows: [pid: number, ppid: number, pgid: number, name: string, uid?: number][]) =>
  [[9500, 1, 9500, "node"] as const, [9501, 9500, 9500, "node"] as const, ...rows]
    .map(
      ([pid, ppid, pgid, name, uid = UID]) =>
        `  ${uid} ${pid} ${ppid} ${pgid} 1000 0:01.00 Fri Oct  9 09:00:00 2026     ${name}\n`,
    )
    .join("");
const lsofOf = (cwds: Record<number, string>) =>
  Object.entries(cwds)
    .map(([pid, cwd]) => `p${pid}\nfcwd\nn${cwd}\n`)
    .join("");

describe("whose processes they are", () => {
  /** Processes and agents by folder or name, after one scan. */
  async function placed(ps: string, cwds: Record<number, string>, folders = [SHOP, API]) {
    const { reader } = tools({ ps, lsof: lsofOf(cwds) });
    const loads = await reader.top(0, folders);
    return Object.fromEntries(
      loads.map((load) => [
        nameOf(load),
        load.owner.kind === "folder"
          ? { processes: load.processes, agents: load.owner.agents }
          : load.processes,
      ]),
    );
  }

  test("two agents in one checkout share one line, with their builds and bridges", async () => {
    const { all, reader } = tools();
    await reader.top(0, [SHOP]);
    all.ps = PS.replace("0:00.50", "0:08.50");
    const loads = await reader.top(10_000, [SHOP]);
    expect(loads[0]).toEqual({
      owner: { kind: "folder", id: "env_shop", agents: 2 },
      cpu: 8_000 / (10_000 * reader.cores),
      memory: (120000 + 400000 + 50000 + 110000 + 300000) * 1024,
      processes: 5,
    });
  });

  test("other users' processes are not counted, however heavy", async () => {
    const { reader } = tools();
    const names = (await reader.top(0, [SHOP])).map(nameOf);
    expect(names).toEqual(["env_shop", "Google Chrome Helper (Renderer)", "bb"]);
  });

  test("one bridge can serve two folders: each agent is found, the bridge stays bb's", async () => {
    const ps = psOf(
      [9510, 9500, 9510, "node"],
      [9511, 9510, 9510, "claude"],
      [9512, 9510, 9510, "claude"],
      [9513, 9512, 9513, "swift-frontend"],
    );
    expect(await placed(ps, { 9511: SHOP.path, 9512: API.path })).toEqual({
      env_shop: { processes: 1, agents: 1 },
      env_api: { processes: 2, agents: 1 },
      bb: 3,
    });
  });

  test("two agents of one bridge in one folder are two", async () => {
    const ps = psOf(
      [9510, 9500, 9510, "node"],
      [9511, 9510, 9510, "claude"],
      [9512, 9510, 9510, "claude"],
    );
    expect(await placed(ps, { 9511: SHOP.path, 9512: SHOP.path })).toEqual({
      env_shop: { processes: 3, agents: 2 },
      bb: 2,
    });
  });

  test("an agent whose folder can't be told stays bb's, and so does its bridge", async () => {
    const ps = psOf(
      [9510, 9500, 9510, "node"],
      [9511, 9510, 9510, "claude"],
      [9512, 9510, 9510, "claude"],
    );
    const known: Record<number, string>[] = [
      { 9511: SHOP.path },
      { 9511: SHOP.path, 9512: "/Users/me" },
    ];
    for (const cwds of known)
      expect(await placed(ps, cwds)).toEqual({ env_shop: { processes: 1, agents: 1 }, bb: 4 });
  });

  test("a terminal of the person's, and a program of theirs in a shared checkout, are no thread's", async () => {
    const own = { id: "env_tree", path: "/trees/1/shop", own: true };
    const ps = psOf(
      [9530, 9500, 9530, "zsh"],
      [9531, 9530, 9531, "vim"],
      [800, 1, 800, "Code"],
      [801, 1, 801, "cargo"],
    );
    const cwds = { 9530: SHOP.path, 9531: SHOP.path, 800: SHOP.path, 801: "/trees/1/shop/src" };
    expect(await placed(ps, cwds, [SHOP, own])).toEqual({
      zsh: 1,
      vim: 1,
      Code: 1,
      env_tree: { processes: 1, agents: 0 },
      bb: 2,
    });
  });
});

describe("the reader", () => {
  test("asks no tool for arguments or an environment, and for each folder once", async () => {
    const { calls, count, reader } = tools();
    await reader.numbers(0, 60_000);
    await reader.top(0, [SHOP]);
    await reader.top(10_000, [SHOP]);
    const ps = calls.filter(({ tool }) => tool === "ps");
    expect(ps).toHaveLength(2);
    // `-E` prints an environment, `args` and `command` print arguments. `-c` cuts to the bare name.
    expect(ps[0]!.args).toEqual(["-Aceo", "uid=,pid=,ppid=,pgid=,rss=,time=,lstart=,comm="]);
    // Agents and what is left behind. Not the bridges, what the agents run, or anybody else's.
    const lsof = calls.find(({ tool }) => tool === "lsof")!;
    expect(
      lsof.args
        .at(-1)!
        .split(",")
        .map(Number)
        .toSorted((a, b) => a - b),
    ).toEqual([700, 9500, 9511, 9521]);
    expect(count("lsof")).toBe(1);
  });

  test("a process lsof says nothing about is not asked for again", async () => {
    const { count, reader } = tools({ lsof: "" });
    for (const at of [0, 30_000, 60_000]) await reader.top(at, [SHOP]);
    expect(count("lsof")).toBe(1);
  });

  test("a folder tool that fails is tried again at the next scan", async () => {
    const { all, count, reader } = tools({ lsof: new Error("lsof failed") });
    const loads = await reader.top(0, [SHOP]);
    expect(loads.every(({ owner }) => owner.kind === "other")).toBe(true);
    expect(loads.reduce((sum, load) => sum + load.processes, 0)).toBe(8);
    all.lsof = LSOF;
    expect((await reader.top(30_000, [SHOP]))[0]!.owner).toMatchObject({ id: "env_shop" });
    expect(count("lsof")).toBe(2);
  });

  test("finds the thread of an agent that was seen before its folder was known", async () => {
    const { reader } = tools();
    await reader.top(0, []);
    const loads = await reader.top(10_000, [SHOP]);
    expect(loads[0]!.owner).toEqual({ kind: "folder", id: "env_shop", agents: 2 });
  });

  test("measures memory every time, so one peak is one peak and never a shortage", async () => {
    const { all, count, reader } = tools({ sysctl: SYSCTL_CALM.replace("level: 48", "level: 3") });
    const watch = new PressureWatch();
    const shown: unknown[] = [];
    for (const at of [0, 30_000, 60_000, 90_000]) {
      const numbers = await reader.numbers(at, 60_000);
      const reading = { at, cores: 8, disk: null, ...numbers };
      shown.push(watch.update(reading, { ...reading, top: null, topProblem: null }));
      all.sysctl = SYSCTL_CALM;
    }
    expect(shown).toEqual([null, null, null, null]);
    expect(count("sysctl")).toBe(4);
    // The GPU decides nothing, so its tool may rest.
    expect(count("ioreg")).toBe(2);
  });

  test("a tool that fails leaves out its own number only, for one turn", async () => {
    const { all, count, reader } = tools({ ioreg: new Error("ioreg failed") });
    const broken = { memory: { total: 32 * GB }, gpu: null, gpuNote: "Not readable" };
    expect(await reader.numbers(0, 60_000)).toMatchObject({ ...broken, swapInPerSecond: null });
    all.ioreg = IOREG;
    expect(await reader.numbers(30_000, 60_000)).toMatchObject(broken);
    expect(count("ioreg")).toBe(1);
    // Retry asks with 0.
    expect(await reader.numbers(30_001, 0)).toMatchObject({ gpu: 0.18, gpuNote: null });
    all.ioreg = "";
    expect(await reader.numbers(90_001, 60_000)).toMatchObject({ gpu: null });
  });
});

test("lsof may end with 1 and say nothing, any other tool may not", async () => {
  const folder = mkdtempSync(join(tmpdir(), "machines-tools-"));
  try {
    const tool = (name: string, script: string) => {
      const path = join(folder, name);
      writeFileSync(path, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
      return runTool(path, []);
    };
    expect(await tool("lsof", "exit 1")).toBe("");
    expect(await tool("lsof", "echo p1; exit 1")).toBe("p1\n");
    await expect(tool("lsof", "kill -9 $$")).rejects.toThrow("lsof failed");
    await expect(tool("ps", "echo secret; exit 1")).rejects.toThrow(/^ps failed$/);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
