import { describe, expect, test } from "vite-plus/test";
import { Attribution, type Claim, type Proc } from "../src/host/attribution.ts";
import type { HostLoad } from "../src/shared/host-contract.ts";

const MB = 1024 * 1024;
const DAEMON = 100;
const SELF = 101;
const CORES = 4;
const SECOND = 1000;

type Row = [pid: number, ppid: number, name: string, ownMs?: number, more?: Partial<Proc>];
const proc = ([pid, ppid, name, ownMs = 0, more]: Row): Proc => ({
  pid,
  ppid,
  pgid: pid,
  start: `s${pid}`,
  name,
  ownMs,
  endedMs: 0,
  memory: 10 * MB,
  ...more,
});
/** bb as it runs: a launcher, the host daemon, and a worker of a plugin's in the daemon's group. */
const BB: Row[] = [
  [1, 0, "systemd"],
  [90, 1, "node"],
  [DAEMON, 90, "node"],
  [SELF, DAEMON, "node", 0, { pgid: DAEMON }],
];

/** `threads` is what each process carries. Asking is counted, to show who is looked at. */
function machine(threads: Record<number, string> = {}) {
  const asked: number[] = [];
  const attribution = new Attribution({
    selfPid: SELF,
    claim: ({ pid }): Claim | null => {
      asked.push(pid);
      return threads[pid] ? `thread:${threads[pid]}` : null;
    },
  });
  let at = 0;
  return {
    asked,
    /** One scan, ten seconds after the one before. */
    scan: (...rows: Row[]) =>
      byOwner(attribution.update([...BB, ...rows].map(proc), (at += 10 * SECOND), CORES)),
  };
}

const nameOf = ({ owner }: HostLoad) => (owner.kind === "other" ? owner.name : owner.id);
const byOwner = (loads: HostLoad[]) =>
  Object.fromEntries(loads.map((load) => [nameOf(load), load]));
/** The share of four cores that `ms` of work in ten seconds is. */
const share = (ms: number) => ms / (10 * SECOND * CORES);

describe("threads", () => {
  test("two threads in one folder at the same time each get their own agent, build and tests", () => {
    const { scan } = machine({ 201: "a", 301: "b" });
    const rows = (busy: number): Row[] => [
      [200, DAEMON, "node", busy],
      [201, 200, "claude", 2 * busy],
      [202, 201, "bash"],
      [203, 202, "tsc", 10 * busy],
      [300, DAEMON, "node", busy],
      [301, 300, "codex", busy],
      [302, 301, "vitest", 4 * busy],
    ];
    scan(...rows(0));
    const loads = scan(...rows(1000));
    expect(loads["a"]).toEqual({
      owner: { kind: "thread", id: "a" },
      cpu: share(13_000),
      memory: 40 * MB,
      processes: 4,
    });
    expect(loads["b"]).toMatchObject({ cpu: share(6_000), processes: 3 });
  });

  test("a child without the id belongs to its parent's thread, and is asked once", () => {
    const { scan, asked } = machine({ 201: "a" });
    scan([200, DAEMON, "node"], [201, 200, "claude"], [202, 201, "env"], [203, 202, "cc"]);
    const loads = scan(
      [200, DAEMON, "node"],
      [201, 200, "claude"],
      [202, 201, "env"],
      [203, 202, "cc"],
    );
    expect(loads["a"]!.processes).toBe(4);
    expect(asked.filter((pid) => pid === 203)).toHaveLength(1);
  });

  test("a child with an id of its own belongs to that thread, with its own children", () => {
    const { scan } = machine({ 201: "one", 202: "two" });
    const loads = scan(
      [200, DAEMON, "node"],
      [201, 200, "claude"],
      [202, 201, "agent"],
      [203, 202, "tsc"],
    );
    expect([loads["one"]!.processes, loads["two"]!.processes]).toEqual([2, 2]);
  });

  test("an agent that ends leaves its past work to nobody", () => {
    const old = 500_000;
    const { scan } = machine({ 201: "a" });
    scan([200, DAEMON, "node"], [201, 200, "claude", old]);
    // Its bridge waited for it, and with no agent left it is bb's again.
    const loads = scan([200, DAEMON, "node", 0, { endedMs: old + 2000 }]);
    expect(loads["bb"]!.cpu).toBeCloseTo(share(2000), 10);
  });

  test("nor to another agent of the same bridge", () => {
    const old = 500_000;
    const { scan } = machine({ 201: "a", 202: "b" });
    scan([200, DAEMON, "node"], [201, 200, "codex", old], [202, 200, "codex"]);
    const loads = scan([200, DAEMON, "node", 0, { endedMs: old }], [202, 200, "codex", 1000]);
    expect(loads["b"]!.cpu).toBeCloseTo(share(1000), 10);
  });

  test("a whole tree that ends at once is taken off once", () => {
    const { scan } = machine({ 201: "a" });
    scan(
      [200, DAEMON, "node"],
      [201, 200, "claude"],
      [202, 201, "make", 10_000],
      [203, 202, "cc", 20_000],
    );
    const loads = scan([200, DAEMON, "node"], [201, 200, "claude", 0, { endedMs: 33_000 }]);
    expect(loads["a"]!.cpu).toBeCloseTo(share(3000), 10);
  });

  test("a background build keeps its thread when the shell that started it ends", () => {
    const { scan } = machine({ 201: "a" });
    scan([200, DAEMON, "node"], [201, 200, "claude"], [202, 201, "bash"], [203, 202, "cargo"]);
    const loads = scan(
      [200, DAEMON, "node"],
      [201, 200, "claude"],
      [203, 1, "cargo", 5000],
      [204, 203, "rustc", 7000],
    );
    expect(loads["a"]).toMatchObject({ cpu: share(12_000), processes: 4 });
  });

  test("a build left behind before the first scan is found by the id it carries", () => {
    const { scan } = machine({ 203: "a" });
    expect(scan([203, 1, "cargo"], [204, 203, "rustc"])["a"]!.processes).toBe(2);
  });

  test("so is one that the user's own service manager took in", () => {
    const { scan } = machine({ 203: "a" });
    expect(scan([50, 1, "systemd"], [203, 50, "cargo"])["a"]!.processes).toBe(1);
  });

  test("short-lived compilers count once, through the parent that waited for them", () => {
    const { scan } = machine({ 201: "a" });
    scan([200, DAEMON, "node"], [201, 200, "make"], [202, 201, "cc", 3000]);
    // 202 ran 1000 more and ended, and a compiler nobody saw ran 5000.
    const loads = scan([200, DAEMON, "node"], [201, 200, "make", 0, { endedMs: 9000 }]);
    expect(loads["a"]!.cpu).toBeCloseTo(share(6000), 10);
  });

  test("a bridge that serves two threads counts to neither", () => {
    const { scan } = machine({ 201: "a", 202: "b" });
    const loads = scan([200, DAEMON, "node"], [201, 200, "codex"], [202, 200, "codex"]);
    expect([loads["a"]!.processes, loads["b"]!.processes]).toEqual([1, 1]);
    // The launcher, the daemon, the worker and the bridge.
    expect(loads["bb"]!.processes).toBe(4);
  });

  test("a bridge that takes a second thread later goes back to bb", () => {
    const { scan } = machine({ 201: "a", 202: "b" });
    expect(scan([200, DAEMON, "node"], [201, 200, "codex"])["a"]!.processes).toBe(2);
    const loads = scan([200, DAEMON, "node"], [201, 200, "codex"], [202, 200, "codex"]);
    expect(loads["a"]!.processes).toBe(1);
  });

  test("a pid that is used again does not bring its old thread or time along", () => {
    const { scan } = machine({ 201: "a" });
    scan([200, DAEMON, "node"], [201, 200, "claude"], [202, 201, "tsc", 9000]);
    const loads = scan(
      [200, DAEMON, "node"],
      [201, 200, "claude"],
      [60, 1, "sshd"],
      [202, 60, "zsh", 400, { start: "later" }],
    );
    expect(loads["a"]!.processes).toBe(2);
    expect(loads["zsh"]).toMatchObject({ cpu: share(400), processes: 1 });
  });
});

describe("everything else", () => {
  test("goes by program, and the user's own shell in the same folder is not a thread's", () => {
    const { scan } = machine({ 201: "a" });
    const loads = scan(
      [200, DAEMON, "node"],
      [201, 200, "claude"],
      [60, 1, "alacritty"],
      [61, 60, "fish"],
      [62, 61, "vite"],
      [70, 1, "chrome"],
      [71, 70, "chrome"],
    );
    expect(loads["vite"]!.owner).toEqual({ kind: "other", name: "vite" });
    expect(loads["chrome"]).toMatchObject({ processes: 2, memory: 20 * MB });
    expect(loads["a"]!.processes).toBe(2);
  });

  test("counts short-lived children of the user's own programs, but not what a service manager took in", () => {
    const { scan } = machine();
    scan([50, 1, "systemd"], [60, 50, "make"]);
    const loads = scan(
      [50, 1, "systemd", 0, { endedMs: 9000 }],
      [60, 50, "make", 0, { endedMs: 4000 }],
    );
    expect([loads["make"]!.cpu, loads["systemd"]!.cpu]).toEqual([share(4000), 0]);
  });

  test("a bb the user runs shares the line of bb's own", () => {
    const { scan } = machine();
    expect(scan([60, 1, "fish"], [61, 60, "bb"])["bb"]).toMatchObject({
      processes: 4,
      memory: 40 * MB,
    });
    const attribution = new Attribution({ selfPid: SELF, claim: () => null });
    const loads = attribution.update([...BB, [61, 1, "bb"] as Row].map(proc), 0, CORES);
    expect(loads.map(nameOf).toSorted()).toEqual(["bb", "systemd"]);
  });

  test("a terminal opened in bb is the user's, a plugin's worker is bb's", () => {
    const { scan } = machine();
    const loads = scan(
      [210, DAEMON, "fish"],
      [211, 210, "btop"],
      [220, DAEMON, "node", 0, { pgid: DAEMON }],
    );
    expect(loads["fish"]!.processes).toBe(1);
    expect(loads["btop"]!.processes).toBe(1);
    expect(loads["bb"]!.processes).toBe(4);
  });

  test("the first scan has memory but claims no CPU", () => {
    const { scan } = machine({ 201: "a" });
    const loads = scan([200, DAEMON, "node", 99_000], [201, 200, "claude", 99_000]);
    expect(loads["a"]).toMatchObject({ cpu: 0, memory: 20 * MB });
  });

  test("two processes that name each other as parent do not hang it", () => {
    const { scan } = machine();
    expect(scan([80, 81, "x"], [81, 80, "y"])).toMatchObject({ x: {}, y: {} });
  });

  test("a machine full of programs and threads sends a bounded list, the heaviest kept", () => {
    const threads = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [1000 + index, `t${index}`]),
    );
    const { scan } = machine(threads);
    const rows: Row[] = [
      ...Object.keys(threads).map((pid): Row => [Number(pid), 1, "agent"]),
      ...Array.from({ length: 60 }, (_, index): Row => [2000 + index, 1, `p${index}`]),
      [3000, 1, "big", 0, { memory: 900 * MB }],
    ];
    const loads = Object.values(scan(...rows));
    expect(loads.filter((load) => load.owner.kind === "thread")).toHaveLength(40);
    const others = loads.filter((load) => load.owner.kind === "other");
    expect(others).toHaveLength(12);
    expect(nameOf(others[0]!)).toBe("big");
  });
});
