import { afterEach, describe, expect, test } from "vite-plus/test";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../src/server/server.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { Fleet } from "../src/server/lib/fleet.ts";
import { infoOf } from "../src/server/lib/sampler.ts";
import { MachineThreads, nameLoads, type ThreadBook } from "../src/server/lib/threads.ts";
import type { Machine, Overview } from "../src/shared/contract.ts";
import type { HostLoad, HostSample } from "../src/shared/host-contract.ts";

const GB = 1024 ** 3;
const load = (owner: HostLoad["owner"], cpu = 0.1): HostLoad => ({
  owner,
  cpu,
  memory: GB,
  processes: 3,
});
const sample = (more: Partial<HostSample> = {}): HostSample => ({
  cores: 16,
  cpu: 0.25,
  memory: { used: 30 * GB, total: 60 * GB },
  disk: { used: 800 * GB, total: 1000 * GB },
  gpu: 0.03,
  gpuNote: "your programs",
  swapInPerSecond: 0,
  memoryCritical: null,
  top: {
    ageMs: 2_000,
    loads: [
      load({ kind: "thread", id: "thr_a" }),
      load({ kind: "thread", id: "thr_archived" }),
      load({ kind: "thread", id: "thr_other_bb" }),
      load({ kind: "other", name: "chrome" }),
    ],
  },
  topProblem: null,
  ...more,
});

const host = (id: string, name: string, more = {}) =>
  makeHostResponse({ id, name, status: "connected", ...more });
type Host = ReturnType<typeof host>;
type Listed = Record<string, unknown>;
const thread = (id: string, title: string, more: Listed = {}) => ({
  ...makeThreadResponse({ id, title }),
  environmentId: "env_1",
  environmentPath: "/git/shop",
  environmentIsWorktree: false,
  ...more,
});

let stop: (() => Promise<void>) | null = null;
afterEach(async () => {
  await stop?.();
  stop = null;
});

interface World {
  hosts: Host[];
  /** bb's answer to which machines there are, in place of `hosts`. */
  listHosts?: () => Promise<Host[]>;
  answers: Record<string, () => HostSample | Promise<HostSample>>;
  /** bb can't list its threads. */
  noThreads?: boolean;
}

/** The plugin with its service running, on machines that answer what `world` says. */
async function start(world: World) {
  const asked: { hostId: string; looking: boolean }[] = [];
  /** How each machine was asked, whole. */
  const inputs: { fresh: boolean; folders: unknown[] }[] = [];
  const listed: { hostId?: string; threadIds?: string[] }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "machines",
    experimental_callHostRpc: (call) => {
      const { hostId, input } = call as unknown as { hostId: string; input: { looking: boolean } };
      asked.push({ hostId, looking: input.looking });
      inputs.push(input as never);
      return world.answers[hostId]!();
    },
    sdk: {
      hosts: { list: () => world.listHosts?.() ?? Promise.resolve(world.hosts) },
      threads: {
        list: (async (query: { hostId?: string; threadIds?: string[]; archived?: boolean }) => {
          listed.push(query);
          if (world.noThreads) throw new Error("busy");
          const all = query.archived
            ? [thread("thr_archived", "Old one")]
            : [thread("thr_a", "[Shop] Secret launch plan")];
          return all.filter(({ id }) => !query.threadIds || query.threadIds.includes(id));
        }) as never,
      },
    },
  });
  // Nothing it learns goes to the disk.
  bb.storage.kv.set = async () => {
    throw new Error("stored something");
  };
  await plugin(bb);
  const service = harness.behavior.runService("sampler");
  stop = async () => {
    service.controller.abort();
    await service.done;
    await harness.lifecycle.dispose();
  };
  const overview = async (detail = true) =>
    (await harness.callRpc("overview", { detail })) as Overview;
  return {
    harness,
    asked,
    inputs,
    listed,
    overview,
    /** The answer once `met` holds for a machine. */
    async machine(id: string, met: (machine: Machine) => boolean): Promise<Machine> {
      for (let tries = 0; tries < 200; tries++) {
        const found = (await overview()).machines.find((machine) => machine.id === id);
        if (found && met(found)) return found;
        await sleep(10);
      }
      throw new Error(`${id} never got there`);
    },
  };
}
const never = () => new Promise<HostSample>(() => {});
const LINUX = { family: "linux", id: "arch", idLike: [], name: "Arch", version: null } as const;

describe("the machines", () => {
  test("one that hangs holds up neither the others nor the list", async () => {
    const { machine, overview } = await start({
      hosts: [host("h1", "Asleep"), host("h2", "Awake")],
      answers: { h1: never, h2: sample },
    });
    const awake = await machine("h2", ({ reading }) => reading !== null);
    expect(awake.reading).toMatchObject({ cpu: 0.25, gpuNote: "your programs" });
    const asleep = (await overview()).machines[0]!;
    // Nothing is known, and nothing is claimed.
    expect(asleep).toMatchObject({ name: "Asleep", reading: null, problem: null, top: null });
  });

  test("offline ones come last, and cloud and temporary ones not at all", async () => {
    const { overview } = await start({
      hosts: [
        host("h1", "Away", { status: "disconnected", lastSeenAt: 1234 }),
        host("h2", "Here"),
        host("h3", "Cloud", { kind: "cloud" }),
        host("h4", "Sandbox", { type: "ephemeral" }),
      ],
      answers: { h2: sample },
    });
    const { machines } = await overview();
    expect(machines.map(({ name, online }) => [name, online])).toEqual([
      ["Here", true],
      ["Away", false],
    ]);
    expect(machines[1]!.seenAt).toBe(1234);
  });

  test("a failure says why, and Retry reads again at once", async () => {
    const world: World = {
      hosts: [host("h1", "Mac")],
      answers: {
        h1: () => {
          throw new Error("Machines reads Linux and macOS only\nstack");
        },
      },
    };
    const { machine, harness } = await start(world);
    const failed = await machine("h1", ({ problem }) => problem !== null);
    expect(failed.problem).toContain("Machines reads Linux and macOS only");
    expect(failed.problem).not.toContain("stack");
    world.answers["h1"] = () => sample();
    expect(await harness.callRpc("retry", { machineId: "h1" })).toEqual({ ok: true });
    const good = await machine("h1", () => true);
    expect([good.problem, good.reading?.cpu]).toEqual([null, 0.25]);
  });

  test("one that drops keeps its last numbers, with the time they are from", async () => {
    const world: World = { hosts: [host("h1", "Mac")], answers: { h1: sample } };
    const { machine, harness } = await start(world);
    const before = await machine("h1", ({ reading }) => reading !== null);
    world.hosts = [host("h1", "Mac", { status: "disconnected", lastSeenAt: 99 })];
    world.answers["h1"] = () => {
      throw new Error("host disconnected");
    };
    await harness.callRpc("retry", { machineId: "h1" });
    const after = await machine("h1", ({ online }) => !online);
    expect(after.reading).toEqual(before.reading);
    expect(after).toMatchObject({ seenAt: 99, problem: null, pressure: null });
  });

  test("who uses it can fail alone, with a reason, and the last list stays with its time", async () => {
    const world: World = {
      hosts: [host("h1", "Mac")],
      answers: { h1: () => sample({ top: null, topProblem: "ps failed" }) },
    };
    const { machine, harness } = await start(world);
    const retry = () => harness.callRpc("retry", { machineId: "h1" });
    const cold = await machine("h1", ({ topProblem }) => topProblem !== null);
    expect(cold).toMatchObject({ top: null, topProblem: "ps failed", problem: null });
    expect(cold.reading?.cpu).toBe(0.25);
    world.answers["h1"] = () => sample();
    await retry();
    const good = await machine("h1", () => true);
    expect([good.topProblem, good.top?.others[0]?.name]).toEqual([null, "chrome"]);
    world.answers["h1"] = () => sample({ cpu: 0.75, top: null, topProblem: "ps failed" });
    await retry();
    const warm = await machine("h1", () => true);
    expect(warm).toMatchObject({ top: good.top!, topProblem: "ps failed", reading: { cpu: 0.75 } });
  });

  test("a thread list that bb does not give is a reason too", async () => {
    const world: World = { hosts: [host("h1", "PC")], answers: { h1: sample }, noThreads: true };
    const { machine } = await start(world);
    const { top, topProblem, reading } = await machine("h1", (found) => found.topProblem !== null);
    expect([top, topProblem, reading?.cpu]).toEqual([null, "bb didn’t list its threads", 0.25]);
  });

  test("one that answers nonsense loses those values, and the others lose nothing", async () => {
    const bad = {
      cores: 0,
      cpu: 7,
      memory: { used: 200, total: 100 },
      disk: { used: 0, total: 0 },
      swapInPerSecond: -1,
      top: {
        ageMs: 0,
        loads: [
          { ...load({ kind: "other", name: "bad" }), cpu: -1 },
          ...Array.from({ length: 500 }, (_, index) => load({ kind: "other", name: `p${index}` })),
        ],
      },
    } as unknown as Partial<HostSample>;
    const { machine, overview } = await start({
      hosts: [host("h1", "Bad"), host("h2", "Good")],
      answers: { h1: () => sample(bad), h2: sample },
    });
    const good = await machine("h2", ({ top }) => top !== null);
    const found = await machine("h1", ({ top }) => top !== null);
    expect(found.reading).toMatchObject({ cores: null, cpu: null, memory: null, disk: null });
    expect(found.reading!.gpu).toBe(0.03);
    expect(found.problem).toBeNull();
    expect(found.top!.others.map(({ name }) => name)).not.toContain("bad");
    expect(found.top!.others.length).toBeLessThanOrEqual(60);
    expect(good.reading?.memory).toEqual({ used: 30 * GB, total: 60 * GB });
    expect((await overview()).machines).toHaveLength(2);
  });

  test("one short of memory that drops and comes back well is not amber", async () => {
    const short = () => sample({ memory: { used: 99, total: 100 } });
    const fleet = new Fleet();
    const info = (online: boolean) => ({ ...infoOf(host("h1", "Mac")), online });
    const top = { at: 0, threads: [], others: [] };
    fleet.setMachines([info(true)]);
    for (const at of [0, 30_000, 60_000]) fleet.succeeded("h1", short(), top, at);
    expect(fleet.overview(60_000, false)[0]!.pressure).toBe("memory");
    fleet.setMachines([info(false)]);
    fleet.setMachines([info(true)]);
    // Within the 90 seconds that a silence may last, and between short and clear.
    fleet.succeeded("h1", sample({ memory: { used: 92, total: 100 } }), top, 80_000);
    expect(fleet.overview(80_000, false)[0]!.pressure).toBeNull();
  });

  test("a first list of machines that failed is asked for again at once", async () => {
    for (const ask of ["overview", "cli"]) {
      let lists = 0;
      const { harness } = await start({
        hosts: [],
        listHosts: async () => {
          if (++lists === 1) throw new Error("busy");
          return [host("h1", "Mac")];
        },
        answers: { h1: sample },
      });
      await sleep(20);
      expect(lists).toBe(1);
      const from = performance.now();
      if (ask === "overview") await harness.callRpc("overview", { detail: true });
      else expect((await harness.behavior.runCli([])).stdout).toContain("Mac");
      expect(performance.now() - from).toBeLessThan(1_000);
      await stop!();
      stop = null;
    }
  });

  test("so does Retry, for the list and then the machine", async () => {
    let lists = 0;
    const { harness, inputs } = await start({
      hosts: [],
      listHosts: async () => {
        if (++lists === 1) throw new Error("busy");
        return [host("h1", "Mac")];
      },
      answers: { h1: sample },
    });
    await sleep(20);
    const from = performance.now();
    expect(await harness.callRpc("retry", { machineId: "h1" })).toEqual({ ok: true });
    expect(performance.now() - from).toBeLessThan(1_000);
    await sleep(50);
    expect(inputs.map(({ fresh }) => fresh)).toEqual([true]);
  });

  test("Retry ends a reading that hangs and begins a new one, which takes nothing old", async () => {
    const world: World = { hosts: [host("h1", "Mac")], answers: { h1: never } };
    const { harness, inputs, machine } = await start(world);
    await sleep(20);
    world.answers["h1"] = sample;
    const from = performance.now();
    expect(await harness.callRpc("retry", { machineId: "h1" })).toEqual({ ok: true });
    expect(performance.now() - from).toBeLessThan(1_000);
    expect(inputs.map(({ fresh }) => fresh)).toEqual([false, true]);
    expect((await machine("h1", () => true)).reading?.cpu).toBe(0.25);
  });

  test.each(["before", "after"])(
    "Retry for a machine that is away is forgotten, pressed %s bb has listed it",
    async (when) => {
      const away = [host("h1", "Mac", { status: "disconnected" })];
      const first = Promise.withResolvers<Host[]>();
      const world: World = { hosts: away, listHosts: () => first.promise, answers: { h1: sample } };
      const { harness, overview, machine, inputs } = await start(world);
      if (when === "after") first.resolve(away);
      if (when === "after") await overview();
      const retry = harness.callRpc("retry", { machineId: "h1" });
      first.resolve(away);
      await retry;
      await overview();
      delete world.listHosts;
      world.hosts = [host("h1", "Mac")];
      await harness.behavior.runCli([]);
      await machine("h1", ({ reading }) => reading !== null);
      expect(inputs.map(({ fresh }) => fresh)).toEqual([false]);
    },
  );

  test("a caller that leaves is not waited for", async () => {
    const { harness } = await start({ hosts: [host("h1", "Mac")], answers: { h1: never } });
    await sleep(20);
    const caller = new AbortController();
    const from = performance.now();
    const asked = harness.callRpc("retry", { machineId: "h1" }, { signal: caller.signal });
    setTimeout(() => caller.abort(), 50);
    await Promise.resolve(asked).catch(() => {});
    expect(performance.now() - from).toBeLessThan(1_000);
  });

  test("only a Mac is told the folders of its threads, and Linux's are not listed", async () => {
    const { inputs, listed, machine } = await start({
      hosts: [host("h1", "PC", { os: LINUX })],
      answers: { h1: sample },
    });
    const { top } = await machine("h1", (found) => found.top !== null);
    expect(top!.threads).toHaveLength(2);
    expect(inputs[0]!.folders).toEqual([]);
    expect(listed.every(({ threadIds }) => threadIds !== undefined)).toBe(true);
    await stop!();
    const mac = await start({ hosts: [host("h1", "Mac")], answers: { h1: sample } });
    await mac.machine("h1", (found) => found.top !== null);
    expect(mac.inputs[0]!.folders).toEqual([
      { id: expect.stringMatching(/^[0-9a-f]{16}$/), path: "/git/shop", own: false },
    ]);
  });

  test("a thread bb does not know is asked for once, and only on its own machine", async () => {
    const { harness, listed, machine } = await start({
      hosts: [host("h1", "PC", { os: LINUX })],
      answers: { h1: sample },
    });
    await machine("h1", (found) => found.top !== null);
    for (let turn = 0; turn < 4; turn++) await harness.callRpc("retry", { machineId: "h1" });
    const unknown = listed.filter(({ threadIds }) => threadIds?.includes("thr_other_bb"));
    // Once among those in use, and once among the archived.
    expect(unknown).toHaveLength(2);
    expect(listed.every(({ hostId }) => hostId === "h1")).toBe(true);
  });

  test("is asked for closer readings only while someone looks", async () => {
    const { asked, overview } = await start({
      hosts: [host("h1", "Mac")],
      answers: { h1: sample },
    });
    const glance = await overview(false);
    await sleep(30);
    expect(glance.machines[0]).toMatchObject({ history: null, top: null });
    expect(asked).toEqual([{ hostId: "h1", looking: false }]);
    await overview(true);
    await sleep(30);
    expect(asked.at(-1)).toEqual({ hostId: "h1", looking: true });
  });
});

describe("names", () => {
  test("a thread has its title, an archived one too, and another bb's stay unknown", async () => {
    const { machine } = await start({ hosts: [host("h1", "PC")], answers: { h1: sample } });
    const { top } = await machine("h1", (machine) => machine.top !== null);
    expect(top!.threads.map(({ threads }) => threads)).toEqual([
      [{ id: "thr_a", title: "[Shop] Secret launch plan" }],
      [{ id: "thr_archived", title: "Old one" }],
    ]);
    expect(top!.others.map(({ name }) => name)).toEqual(["chrome", "Unknown threads"]);
  });

  test("two environments in one folder are one folder, with the threads of both", async () => {
    const shared = [
      thread("t1", "One", { environmentId: "env_1", status: "active" }),
      thread("t2", "Two", { environmentId: "env_2", status: "active" }),
    ] as never[];
    const book = async (threads: never[]) => {
      const bb = { sdk: { threads: { list: async () => threads } } };
      const known = new MachineThreads(bb as never, "h1");
      const { signal } = new AbortController();
      const { folders } = await known.read({ now: 0, looking: true, needsFolders: true }, signal);
      expect(folders).toHaveLength(1);
      const loads = [load({ kind: "folder", id: folders[0]!.id, agents: 2 })];
      return { id: folders[0]!.id, top: nameLoads(loads, known, 0) };
    };
    const one = await book(shared);
    expect(one.top.threads[0]!.threads.map(({ id }) => id)).toEqual(["t1", "t2"]);
    // The order they are listed in changes nothing a machine has remembered.
    expect((await book(shared.toReversed())).id).toBe(one.id);
  });

  test("no two lines have the same name", () => {
    const folder = (id: string, path: string) => ({ id, path, own: true });
    const loads = [
      load({ kind: "folder", id: "e1", agents: 1 }),
      load({ kind: "folder", id: "e2", agents: 1 }),
      load({ kind: "folder", id: "e3", agents: 1 }),
      load({ kind: "other", name: "Unknown threads" }),
      load({ kind: "thread", id: "gone" }),
    ];
    const folders = [
      folder("e1", "/trees/one/shop"),
      folder("e2", "/trees/two/shop"),
      folder("e3", "/git/api"),
    ];
    const top = nameLoads(loads, { threads: new Map(), folders }, 0);
    expect(top.threads.map((line) => line.folder)).toEqual([
      { id: "e1", name: "one/shop" },
      { id: "e2", name: "two/shop" },
      { id: "e3", name: "api" },
    ]);
    // However long the part they share is.
    const long = "x".repeat(300);
    const twins = [folder("e1", `/a/${long}/shop`), folder("e2", `/b/${long}/shop`)];
    const both = nameLoads(loads.slice(0, 2), { threads: new Map(), folders: twins }, 0);
    expect(new Set(both.threads.map((line) => line.folder!.name)).size).toBe(2);
    expect(top.others).toEqual([
      { name: "Unknown threads", cpu: 0.2, memory: 2 * GB, processes: 6 },
    ]);
  });

  const book = (...running: boolean[]): ThreadBook => ({
    folders: [{ id: "env_1", path: "/Users/me/git/shop", own: false }],
    threads: new Map(
      running.map((isRunning, index) => [
        `t${index}`,
        {
          id: `t${index}`,
          title: `Thread ${index}`,
          environmentId: "env_1",
          environmentPath: "/Users/me/git/shop",
          isRunning,
          isWorktree: false,
        },
      ]),
    ),
  });
  const named = (agents: number, ...running: boolean[]) => {
    const [found] = nameLoads(
      [load({ kind: "folder", id: "env_1", agents })],
      book(...running),
      0,
    ).threads;
    return found!.folder?.name ?? found!.threads.map(({ id }) => id).join("+");
  };

  test("a folder names the threads it can only be, and never guesses", () => {
    expect(named(1, true)).toBe("t0");
    expect(named(1, false)).toBe("t0");
    expect(named(2, true, true)).toBe("t0+t1");
    // Three threads and two agents, two of the threads at work.
    expect(named(2, true, false, true)).toBe("t0+t2");
    // Two agents but one thread at work: the other could be any of the rest.
    expect(named(2, true, false, false)).toBe("shop");
    expect(named(1, true, true)).toBe("shop");
  });
});

describe("bb machines", () => {
  const world = (): World => ({
    hosts: [
      host("h1", "Dev PC"),
      host("h2", "Mac", { status: "disconnected", lastSeenAt: Date.now() - 38 * 60_000 }),
    ],
    answers: { h1: sample },
  });

  test("prints the page's numbers, one machine a line", async () => {
    const { harness } = await start(world());
    const { stdout, exitCode } = await harness.behavior.runCli([]);
    expect(exitCode).toBe(0);
    const [header, pc, mac] = stdout.split("\n");
    expect(header).toMatch(/^MACHINE +CPU +MEMORY +DISK +GPU +READ +STATE$/);
    expect(pc).toMatch(
      /^Dev PC +25% of 16 cores +50%, 30 GB free +80%, 200 GB free +3% your programs +\ds ago +ok$/,
    );
    expect(mac).toMatch(/^Mac +- +- +- +- +- +offline for 38m$/);
  });

  test("--top names threads by id, and no output has a title", async () => {
    const { harness } = await start(world());
    const top = await harness.behavior.runCli(["--top"]);
    expect(top.stdout).toContain("thr_a");
    expect(top.stdout).toContain("chrome");
    const json = await harness.behavior.runCli(["--json"]);
    const body = JSON.parse(json.stdout);
    expect(body.machines[0].top.threads[0].threadIds).toEqual(["thr_a"]);
    expect(body.machines[0].reading.memory).toEqual({ used: 30 * GB, total: 60 * GB });
    for (const { stdout } of [top, json]) expect(stdout).not.toContain("Secret launch plan");
  });

  test("--machine does not wait for another machine that hangs", async () => {
    const { harness } = await start({
      hosts: [host("h1", "Asleep"), host("h2", "Awake")],
      answers: { h1: never, h2: sample },
    });
    const from = performance.now();
    const { stdout } = await harness.behavior.runCli(["--machine", "awake"]);
    expect(performance.now() - from).toBeLessThan(1_000);
    expect(stdout).toContain("25% of 16 cores");
  });

  test("says why the processes are missing when there are none to list", async () => {
    const top = { ageMs: 0, loads: [] };
    const empty = world();
    empty.answers["h1"] = () => sample({ top });
    const { harness } = await start(empty);
    await harness.behavior.runCli(["--top"]);
    empty.answers["h1"] = () => sample({ top: null, topProblem: "ps failed" });
    const { stdout } = await harness.behavior.runCli(["--top"]);
    expect(stdout).toContain("couldn't read the processes: ps failed");
  });

  test("prints nothing that could steer a terminal", async () => {
    const evil = "\u001b]52;c;aGk=\u0007x\r\ny\u009b2J\u202e";
    const { harness } = await start({
      hosts: [host("h1", `PC${evil}`)],
      answers: {
        h1: () =>
          sample({
            gpuNote: evil,
            top: { ageMs: 0, loads: [load({ kind: "other", name: `Web Content (1)${evil}` })] },
          }),
      },
    });
    for (const args of [["--top"], ["--top", "--json"]]) {
      const { stdout } = await harness.behavior.runCli(args);
      expect(stdout).toContain("Web Content (1)");
      // oxlint-disable-next-line no-control-regex -- this is what must not be there.
      expect(stdout.replaceAll("\n", "")).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/);
    }
    // One line for the header and the machine, a blank one, its name, and the process.
    expect((await harness.behavior.runCli(["--top"])).stdout.trim().split("\n")).toHaveLength(5);
  });

  test("says so when there is no machine", async () => {
    const { harness } = await start({ hosts: [], answers: {} });
    expect((await harness.behavior.runCli([])).stdout).toBe(
      "No machines of your own are connected to bb.\n",
    );
  });

  test("--machine picks one by name or id, and says which there are", async () => {
    const { harness } = await start(world());
    for (const wanted of ["dev pc", "h1"]) {
      const { stdout } = await harness.behavior.runCli(["--machine", wanted]);
      expect(stdout.trim().split("\n")).toHaveLength(2);
    }
    for (const name of ["Toaster", ""]) {
      const wrong = await harness.behavior.runCli(["--machine", name]);
      expect(wrong.exitCode).not.toBe(0);
      expect(wrong.stderr).toContain("Dev PC, Mac");
    }
  });
});
