import { describe, expect, test } from "vite-plus/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderOf, MacReader, parseGpu, type Run, runTool } from "../src/host/macos.ts";
import { IOREG, IOREG_AMD, LSOF, PS, SYSCTL_CALM, UID } from "./fixtures/macos.ts";

describe("what macOS's tools print", () => {
  test("the GPU says how busy it is, under either name", () => {
    expect(parseGpu(IOREG)).toEqual({ gpu: 0.18, gpuNote: null });
    expect(parseGpu(IOREG_AMD).gpu).toBe(0.07);
    expect(parseGpu(IOREG + IOREG_AMD).gpu).toBe(0.18);
    expect(parseGpu("")).toEqual({ gpu: null, gpuNote: "This driver doesn’t tell" });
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
