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
import { nameLoads, type ThreadBook } from "../src/server/lib/threads.ts";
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
const LINUX = { family: "linux", id: "arch", idLike: [], name: "Arch", version: null } as const;

describe("the machines", () => {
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
});

describe("names", () => {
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
