import { afterEach, describe, expect, test } from "bun:test";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../src/server/server.ts";
import { setTimeout as sleep } from "node:timers/promises";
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
  answers: Record<string, () => HostSample | Promise<HostSample>>;
  /** bb can't list its threads. */
  noThreads?: boolean;
}

/** The plugin with its service running, on machines that answer what `world` says. */
async function start(world: World) {
  const asked: { hostId: string; looking: boolean }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "machines",
    experimental_callHostRpc: (call) => {
      const { hostId, input } = call as unknown as { hostId: string; input: { looking: boolean } };
      asked.push({ hostId, looking: input.looking });
      return world.answers[hostId]!();
    },
    sdk: {
      hosts: { list: async () => world.hosts },
      threads: {
        list: (async (query: { threadIds?: string[]; archived?: boolean }) => {
          if (world.noThreads) throw new Error("busy");
          if (!query.threadIds) return [thread("thr_a", "[Shop] Secret launch plan")];
          return query.archived ? [thread("thr_archived", "Old one")] : [];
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
    return found!.folder ?? found!.threads.map(({ id }) => id).join("+");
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
    const [header, pc, mac] = stdout!.split("\n");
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
    const body = JSON.parse(json.stdout!);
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

  test("--machine picks one by name or id, and says which there are", async () => {
    const { harness } = await start(world());
    for (const wanted of ["dev pc", "h1"]) {
      const { stdout } = await harness.behavior.runCli(["--machine", wanted]);
      expect(stdout!.trim().split("\n")).toHaveLength(2);
    }
    const wrong = await harness.behavior.runCli(["--machine", "Toaster"]);
    expect(wrong.exitCode).not.toBe(0);
    expect(wrong.stderr).toContain("Dev PC, Mac");
  });
});
