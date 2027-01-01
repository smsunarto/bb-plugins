import { afterAll, describe, expect, test } from "vite-plus/test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { inspect } from "node:util";
import { LinuxReader } from "../src/host/linux.ts";
import { busiestEngine, LinuxGpu, parseFdinfo } from "../src/host/linux-gpu.ts";

const SECRET = "sk-live-0123456789-do-not-leak";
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

  test("give up nothing of their environment or arguments", async () => {
    const { folder } = tree(files(machine));
    const reader = new LinuxReader(folder, tree({}).folder, 101, uid);
    const said = JSON.stringify([await reader.numbers(0), await reader.top(0)]);
    expect(said).toContain("thr_a");
    expect(said).not.toContain(SECRET);
    expect(inspect(reader, { depth: 20 })).not.toContain(SECRET);
  });
});

const XE = (id: number, cycles: number, total: number) => `drm-driver:	xe
drm-client-id:	${id}
drm-pdev:	0000:03:00.0
drm-cycles-rcs:	${cycles}
drm-total-cycles-rcs:	${total}
`;

describe("the GPU", () => {
  const clients = (...texts: string[]) =>
    new Map(texts.map((text) => [parseFdinfo(text)!.id, parseFdinfo(text)!.client]));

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
