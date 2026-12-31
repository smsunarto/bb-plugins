import { afterAll, describe, expect, test } from "vite-plus/test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { inspect } from "node:util";
import { LinuxReader, parseCpu, parseMemory, parseStat } from "../src/host/linux.ts";
import { busiestEngine, LinuxGpu, parseFdinfo } from "../src/host/linux-gpu.ts";

const SECRET = "sk-live-0123456789-do-not-leak";
const PAGE = 4096;
const root = mkdtempSync(join(tmpdir(), "machines-linux-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let trees = 0;
/** A folder that stands in for /proc or /sys. */
function tree(files: Record<string, string>, links: Record<string, string> = {}) {
  const folder = join(root, String(++trees));
  const put = (more: Record<string, string>) => {
    for (const [path, text] of Object.entries(more)) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), text);
    }
  };
  mkdirSync(folder);
  put(files);
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    symlinkSync(target, join(folder, path));
  }
  return { folder, put, drop: (path: string) => rmSync(join(folder, path), { recursive: true }) };
}

/** From Dev PC. */
const STAT = `cpu  71215345 7177 26229120 1130532683 1546033 2867903 1229406 0 0 0
cpu0 4811024 356 1779402 70251911 92611 344022 301442 0 0 0
intr 9999`;
const MEMINFO = `MemTotal:       65278132 kB
MemFree:         1893312 kB
MemAvailable:   16612040 kB
Buffers:            7712 kB
Cached:         14250232 kB
`;

describe("the machine's own numbers", () => {
  test("CPU counts work, and not idle time or waiting for a disk", () => {
    expect(parseCpu("cpu  10 20 30 400 50 6 7 8 99 99\n")).toEqual({ busy: 81, total: 531 });
    expect(parseCpu(STAT)!.busy).toBe(71215345 + 7177 + 26229120 + 2867903 + 1229406);
    expect(parseCpu("")).toBeNull();
  });

  test("memory is what MemAvailable leaves, not what MemFree does", () => {
    expect(parseMemory(MEMINFO)).toEqual({
      total: 65278132 * 1024,
      used: (65278132 - 16612040) * 1024,
    });
    // A container's own limit can be below what the machine has to give.
    expect(parseMemory("MemTotal: 100 kB\nMemAvailable: 200 kB\n")).toEqual({
      total: 100 * 1024,
      used: 0,
    });
    expect(parseMemory("MemTotal: 100 kB\n")).toBeNull();
    expect(parseMemory("")).toBeNull();
  });

  test("a share needs two readings, and starts over after a sleep", async () => {
    const { folder, put } = tree({
      stat: "cpu  100 0 0 100 0 0 0 0\n",
      meminfo: MEMINFO,
      vmstat: "pgpgin 5\npswpin 1000\npswpout 9999\n",
    });
    const reader = new LinuxReader(folder, tree({}).folder, 1, 1000);
    expect(await reader.numbers(0)).toMatchObject({
      cpu: null,
      swapInPerSecond: null,
      gpu: null,
      gpuNote: "None found",
    });
    put({ stat: "cpu  175 0 0 125 0 0 0 0\n", vmstat: "pswpin 3000\npswpout 99999\n" });
    expect(await reader.numbers(10_000)).toMatchObject({
      cpu: 0.75,
      swapInPerSecond: (2000 * PAGE) / 10,
      memoryCritical: null,
    });
    reader.forget();
    expect(await reader.numbers(9e6)).toMatchObject({ cpu: null, swapInPerSecond: null });
  });
});

interface Fake {
  ppid: number;
  pgid?: number;
  name: string;
  ticks?: number;
  rss?: number;
  shared?: number;
  environ?: string;
  start?: number;
}
const statOf = (pid: number, { ppid, pgid = pid, name, ticks = 0, rss = 10, start = 7 }: Fake) =>
  `${pid} (${name}) S ${ppid} ${pgid} ${pgid} 0 -1 4194560 1 2 3 4 ${ticks} 0 0 0 20 0 1 0 ${start} 99999 ${rss} 18446744073709551615 1 1 0`;
const files = (procs: Record<number, Fake>) =>
  Object.fromEntries(
    Object.entries(procs).flatMap(([pid, fake]) => [
      [`${pid}/stat`, statOf(Number(pid), fake)],
      [`${pid}/statm`, `99999 ${fake.rss ?? 10} ${fake.shared ?? 0} 1 0 1 0`],
      [`${pid}/environ`, fake.environ ?? `API_KEY=${SECRET}\0`],
      [`${pid}/cmdline`, `${fake.name}\0--token=${SECRET}\0`],
    ]),
  );

const uid = process.getuid!();

describe("processes", () => {
  test("a name may hold spaces and brackets", () => {
    const text = statOf(42, { ppid: 7, pgid: 40, name: "a) S 1 (b", ticks: 5, rss: 3 });
    expect(parseStat(text, PAGE)).toEqual({
      pid: 42,
      ppid: 7,
      pgid: 40,
      start: "7",
      name: "a) S 1 (b",
      ownMs: 50,
      endedMs: 0,
      memory: 3 * PAGE,
    });
    expect(parseStat("", PAGE)).toBeNull();
  });

  const machine: Record<number, Fake> = {
    1: { ppid: 0, name: "systemd" },
    2: { ppid: 0, name: "kthreadd" },
    3: { ppid: 2, name: "kworker/0:0" },
    100: { ppid: 1, name: "node" },
    101: { ppid: 100, pgid: 100, name: "node" },
    200: { ppid: 100, name: "node" },
    201: { ppid: 200, name: "claude", environ: `API_KEY=${SECRET}\0BB_THREAD_ID=thr_a\0` },
    202: { ppid: 201, name: "tsc", ticks: 100, rss: 20_000, shared: 5_000 },
    300: { ppid: 1, name: "chrome" },
  };

  test("are added up by thread, without memory they share or the kernel's own", async () => {
    const { folder, put, drop } = tree(files(machine));
    const reader = new LinuxReader(folder, tree({}).folder, 101, uid);
    await reader.top(0);
    put({ "202/stat": statOf(202, { ...machine[202]!, ticks: 600 }) });
    drop("300");
    const loads = await reader.top(10_000);
    expect(loads).toEqual([
      {
        owner: { kind: "thread", id: "thr_a" },
        cpu: 5_000 / (10_000 * reader.cores),
        memory: (10 + 10 + 15_000) * PAGE,
        processes: 3,
      },
      { owner: { kind: "other", name: "bb" }, cpu: 0, memory: 20 * PAGE, processes: 2 },
      { owner: { kind: "other", name: "systemd" }, cpu: 0, memory: 10 * PAGE, processes: 1 },
    ]);
  });

  test("start over after a sleep, and keep their threads", async () => {
    const { folder, put, drop } = tree(files(machine));
    const reader = new LinuxReader(folder, tree({}).folder, 101, uid);
    await reader.top(0);
    // The build's own shell ends, so only what was seen before says whose it is.
    drop("201");
    put({ "202/stat": statOf(202, { ...machine[202]!, ppid: 1, ticks: 90_000 }) });
    expect(reader.canCompare(90_000)).toBe(true);
    expect(reader.canCompare(8 * 3_600_000)).toBe(false);
    const cpuOf = async (at: number) =>
      (await reader.top(at)).find(({ owner }) => owner.kind === "thread")!.cpu;
    await reader.top(8 * 3_600_000);
    put({ "202/stat": statOf(202, { ...machine[202]!, ppid: 1, ticks: 90_100 }) });
    expect(await cpuOf(8 * 3_600_000 + 1_000)).toBeCloseTo(1 / reader.cores, 10);
  });

  test("give up nothing of their environment or arguments", async () => {
    const { folder } = tree(files(machine));
    const reader = new LinuxReader(folder, tree({}).folder, 101, uid);
    const said = JSON.stringify([await reader.numbers(0), await reader.top(0)]);
    expect(said).toContain("thr_a");
    expect(said).not.toContain(SECRET);
    expect(inspect(reader, { depth: 20 })).not.toContain(SECRET);
  });

  test("go by their program where the kernel cut the name or Node replaced it", async () => {
    const { folder } = tree(
      files({
        1: { ppid: 0, name: "systemd" },
        10: { ppid: 1, name: "node-MainThread" },
        11: { ppid: 1, name: "a-very-long-nam" },
        12: { ppid: 1, name: "renamed-by-hand" },
        13: { ppid: 1, name: "MainThread" },
        14: { ppid: 1, name: "Unity Main Thre" },
      }),
      {
        "10/exe": "/usr/bin/node",
        "11/exe": "/opt/a-very-long-name-indeed (deleted)",
        "12/exe": "/usr/bin/python3",
        "14/exe": "/opt/unity/Editor/Unity",
      },
    );
    const loads = await new LinuxReader(folder, tree({}).folder, 999, uid).top(0);
    const names = loads.map(({ owner }) => owner.kind === "other" && owner.name);
    expect(names.toSorted()).toEqual([
      "MainThread",
      "Unity",
      "a-very-long-name-indeed",
      "node",
      "renamed-by-hand",
      "systemd",
    ]);
  });
});

/** From Dev PC's Arrow Lake graphics. */
const I915 = (id: number, render: number, video = 0) => `pos:	0
flags:	02100002
mnt_id:	38
ino:	919
drm-driver:	i915
drm-client-id:	${id}
drm-pdev:	0000:00:02.0
drm-total-system0:	49552 KiB
drm-engine-render:	${render} ns
drm-engine-copy:	0 ns
drm-engine-video:	${video} ns
drm-engine-capacity-video:	2
drm-engine-video-enhance:	0 ns
`;
const XE = (id: number, cycles: number, total: number) => `drm-driver:	xe
drm-client-id:	${id}
drm-pdev:	0000:03:00.0
drm-cycles-rcs:	${cycles}
drm-total-cycles-rcs:	${total}
`;

describe("the GPU", () => {
  test("reads a driver's counters", () => {
    const { id, driver, client, capacity } = parseFdinfo(I915(7, 500, 40))!;
    expect([id, driver]).toEqual(["0000:00:02.0/7", "i915"]);
    expect(Object.fromEntries(client.engines)).toEqual({
      render: 500,
      copy: 0,
      video: 40,
      "video-enhance": 0,
    });
    expect(Object.fromEntries(capacity)).toEqual({ video: 2 });
    expect(parseFdinfo("pos:	0\nflags:	02\n")).toBeNull();
  });

  const clients = (...texts: string[]) =>
    new Map(texts.map((text) => [parseFdinfo(text)!.id, parseFdinfo(text)!.client]));

  test("is as busy as its busiest engine, over all programs", () => {
    const before = clients(I915(1, 0), I915(2, 0));
    const now = clients(I915(1, 2e9, 9e9), I915(2, 1e9), I915(3, 8e9));
    // Render: 3 s of 10. Video: 9 s over its two units. Program 3 is new, so not known yet.
    expect(busiestEngine(before, now, new Map([["video", 2]]), 10_000)).toBeCloseTo(0.45, 10);
    expect(busiestEngine(before, before, new Map(), 10_000)).toBe(0);
  });

  test("counts cycles against the driver's own total where it gives one", () => {
    const share = busiestEngine(
      clients(XE(1, 100, 1000)),
      clients(XE(1, 350, 2000)),
      new Map(),
      10_000,
    );
    expect(share).toBeCloseTo(0.25, 10);
  });

  /** /sys with one card, run by `driver`. */
  const card = (driver: string, more: Record<string, string> = {}) =>
    tree(
      { "class/drm/card1/dev": "", "class/drm/card1-DP-1/status": "connected", ...more },
      { "class/drm/card1/device/driver": `../../../bus/pci/drivers/${driver}` },
    ).folder;

  test("counts a device a program opened twice once, and says whose work it is", async () => {
    const proc = tree(
      { "9/fdinfo/3": I915(1, 0), "9/fdinfo/4": I915(1, 0), "9/fdinfo/5": "pos:	0\n" },
      { "9/fd/3": "/dev/dri/renderD128", "9/fd/4": "/dev/dri/card1", "9/fd/5": "/tmp/x" },
    );
    const gpu = new LinuxGpu(proc.folder, card("i915"));
    expect(await gpu.read(0)).toEqual({ share: null, note: null });
    proc.put({ "9/fdinfo/3": I915(1, 2e9), "9/fdinfo/4": I915(1, 2e9) });
    expect(await gpu.read(10_000)).toEqual({ share: 0.2, note: "your programs" });
  });

  test("comes from the driver where that says it, and says so when nothing does", async () => {
    const amd = card("amdgpu", { "class/drm/card1/device/gpu_busy_percent": "37\n" });
    expect(await new LinuxGpu(tree({}).folder, amd).read(0)).toEqual({
      share: 0.37,
      note: null,
    });
    expect(await new LinuxGpu(tree({}).folder, card("i915")).read(0)).toEqual({
      share: null,
      note: "This driver doesn’t tell",
    });
  });

  test("is searched for only where the driver counts it", async () => {
    // Even a program that seems to count: nobody looks.
    const proc = tree({ "9/fdinfo/3": I915(1, 0) }, { "9/fd/3": "/dev/dri/card1" });
    for (const [driver, note] of [
      ["nvidia", "This driver doesn’t tell"],
      ["xe", null],
    ] as const)
      expect((await new LinuxGpu(proc.folder, card(driver)).read(0)).note).toBe(note);
  });

  test("starts over after a sleep", async () => {
    const proc = tree({ "9/fdinfo/3": I915(1, 0) }, { "9/fd/3": "/dev/dri/card1" });
    const gpu = new LinuxGpu(proc.folder, card("i915"));
    await gpu.read(0);
    gpu.forget();
    proc.put({ "9/fdinfo/3": I915(1, 9e12) });
    expect(await gpu.read(9e6)).toEqual({ share: null, note: null });
  });
});

test.runIf(process.platform === "linux")("reads the machine this test runs on", async () => {
  const reader = new LinuxReader();
  await reader.numbers(0);
  await reader.top(0);
  await sleep(100);
  const { cpu, memory } = await reader.numbers(100);
  expect(cpu).toBeGreaterThanOrEqual(0);
  expect(cpu).toBeLessThanOrEqual(1);
  expect(memory!.used).toBeLessThan(memory!.total);
  expect((await reader.top(100)).length).toBeGreaterThan(0);
});
