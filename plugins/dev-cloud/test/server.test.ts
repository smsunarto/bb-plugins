import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { Effect, Layer } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { Gcloud, GcloudFailed, type Vm } from "../src/server/gcloud.ts";
import { devCloudPlugin } from "../src/server/server.ts";
import type { View } from "../src/shared/contract.ts";

const HOST = "host_cloud";
const MINUTE = 60_000;
const NOW = Date.parse("2027-01-01T12:00:00Z");

/** A thread at rest since long ago, as `threads.list` has it. */
const thread = (more: object = {}) => ({
  ...makeThreadResponse({ id: "thr_1" }),
  status: "idle",
  statusChangedAt: NOW - 600 * MINUTE,
  hasPendingInteraction: false,
  activity: {
    activeBackgroundAgentCount: 0,
    activeBackgroundCommandCount: 0,
    activePlanModeCount: 0,
    activeWorkflowCount: 0,
  },
  ...more,
});

const fail = (message: string) => Effect.fail(new GcloudFailed({ message }));

/** Google, bb's threads and bb's connection, to be changed as a test goes on. */
function makeWorld() {
  const world = {
    vm: { status: "RUNNING", startedAt: NOW - 600 * MINUTE } as Vm,
    connected: true,
    threads: [thread()] as object[],
    starting: [] as { id: string; hostId: string | null }[],
    describe: () => Effect.sync(() => world.vm) as Effect.Effect<Vm, GcloudFailed>,
    start: () =>
      Effect.sync(
        () => void (world.vm = { status: "RUNNING", startedAt: Date.now() }),
      ) as Effect.Effect<void, GcloudFailed>,
    stop: () =>
      Effect.sync(() => void (world.vm = { ...world.vm, status: "TERMINATED" })) as Effect.Effect<
        void,
        GcloudFailed
      >,
    hosts: ["scott-dev-cloud", "Dev PC"],
    asked: { describe: 0, start: 0, stop: 0 },
  };
  return world;
}
type World = ReturnType<typeof makeWorld>;

beforeEach(() => {
  vi.useFakeTimers({
    now: NOW,
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
});
let stop = async () => {};
afterEach(async () => {
  vi.useRealTimers();
  await stop();
});

/** Lets everything that waits for no clock finish. */
const settle = async () => {
  for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
};
async function pass(minutes: number) {
  for (let half = 0; half < minutes * 2; half++) {
    await vi.advanceTimersByTimeAsync(MINUTE / 2);
    await settle();
  }
}

async function run(world: World) {
  const count = (name: keyof World["asked"]) =>
    Effect.suspend((): Effect.Effect<never, GcloudFailed> => {
      world.asked[name]++;
      return world[name]() as Effect.Effect<never, GcloudFailed>;
    });
  const gcloud = Layer.succeed(Gcloud, {
    describe: count("describe"),
    start: count("start"),
    stop: count("stop"),
  });
  const host = createFakePluginHost({
    pluginId: "dev-cloud",
    sdk: {
      hosts: {
        list: async () =>
          world.hosts.map((name, index) =>
            makeHostResponse({
              id: index === 0 ? HOST : `host_${index}`,
              name,
              status: world.connected ? "connected" : "disconnected",
            }),
          ),
      },
      environments: { get: (async () => ({ hostId: HOST })) as never },
      threads: {
        listRunning: async () => world.starting,
        list: (async ({ hostId }: { hostId: string }) => {
          expect(hostId).toBe(HOST);
          return world.threads;
        }) as never,
      },
    },
  });
  const plugin = devCloudPlugin(gcloud);
  await plugin(host.bb);
  let { harness } = host;
  let service = harness.behavior.runService("sleep-timer");
  const end = async () => {
    service.controller.abort();
    await service.done;
  };
  stop = async () => {
    await end();
    await harness.lifecycle.dispose();
  };
  await settle();
  const call = async (method: "state" | "check" | "wake") =>
    (await harness.behavior.callRpc(method, null)) as View;
  return {
    harness,
    call,
    restart: async () => {
      await end();
      ({ harness } = await harness.lifecycle.reload(plugin));
      service = harness.behavior.runService("sleep-timer");
      await settle();
    },
  };
}

describe("the sleep timer", () => {
  test("shuts the machine down after an hour without a thread, and not before", async () => {
    const world = makeWorld();
    const { call } = await run(world);
    expect(await call("state")).toMatchObject({ state: "awake", sleepsAt: NOW + 60 * MINUTE });
    await pass(59);
    expect(world.asked.stop).toBe(0);
    await pass(2);
    expect(world.asked.stop).toBe(1);
    expect(await call("state")).toMatchObject({ state: "asleep", sleepsAt: null, problem: null });
  });

  test("a run begins the hour again when it ends", async () => {
    const world = makeWorld();
    const { call } = await run(world);
    await pass(50);
    world.threads = [thread({ status: "active" })];
    await pass(30);
    expect(await call("state")).toMatchObject({ use: "threads", sleepsAt: null });
    world.threads = [thread({ statusChangedAt: Date.now() })];
    await pass(59);
    expect(world.asked.stop).toBe(0);
    await pass(3);
    expect(world.asked.stop).toBe(1);
  });

  test.each<[string, Partial<World>]>([
    ["starts, and has no environment yet", { starting: [{ id: "thr_2", hostId: HOST }] }],
    ["starts, on a machine bb can't name yet", { starting: [{ id: "thr_2", hostId: null }] }],
    ["stops", { threads: [thread({ status: "stopping" })] }],
    ["waits for an answer", { threads: [thread({ hasPendingInteraction: true })] }],
    ["is in a status this plugin doesn't know", { threads: [thread({ status: "dreaming" })] }],
    [
      "left a command running",
      {
        threads: [thread({ activity: { ...thread().activity, activeBackgroundCommandCount: 1 } })],
      },
    ],
  ])("stays on while a thread %s", async (_, change) => {
    const world = Object.assign(makeWorld(), change);
    await run(world);
    await pass(90);
    expect(world.asked.stop).toBe(0);
  });

  test("a run on another machine changes nothing", async () => {
    const world = makeWorld();
    world.starting = [{ id: "thr_2", hostId: "host_other" }];
    await run(world);
    await pass(61);
    expect(world.asked.stop).toBe(1);
  });

  test("counts a run that came and went between two looks", async () => {
    const world = makeWorld();
    const { harness } = await run(world);
    await pass(59.5);
    await harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thr_2", environmentId: "env_1" }),
    });
    await pass(59);
    expect(world.asked.stop).toBe(0);
    await pass(3);
    expect(world.asked.stop).toBe(1);
  });

  test("leaves a thread alone that starts just before the stop", async () => {
    const world = makeWorld();
    await run(world);
    await pass(59);
    world.describe = () =>
      Effect.sync(() => {
        world.threads = [thread({ status: "active" })];
        return world.vm;
      });
    await pass(5);
    expect(world.asked).toMatchObject({ stop: 0, describe: 2 });
  });

  test("leaves a thread alone that starts while bb lists the others", async () => {
    const world = makeWorld();
    await run(world);
    await pass(59);
    const { threads } = world;
    Object.defineProperty(world, "threads", {
      get: () => {
        if (world.asked.describe === 2) world.starting = [{ id: "thr_2", hostId: HOST }];
        return threads;
      },
    });
    await pass(5);
    expect(world.asked).toMatchObject({ stop: 0, describe: 2 });
  });

  test.each([
    ["no machine", ["Dev Cloud", "Dev PC"]],
    ["two machines", ["scott-dev-cloud", "scott-dev-cloud"]],
  ])("stops nothing while bb has %s of that name", async (found, hosts) => {
    const world = Object.assign(makeWorld(), { hosts });
    const { call } = await run(world);
    await pass(90);
    expect(world.asked).toEqual({ describe: 0, start: 0, stop: 0 });
    await expect(call("state")).rejects.toThrow(`bb has ${found} named scott-dev-cloud`);
  });

  test("stays on when Google doesn't say since when it runs", async () => {
    const world = makeWorld();
    world.vm = { status: "RUNNING", startedAt: null };
    await run(world);
    await pass(90);
    expect(world.asked.stop).toBe(0);
  });

  test("waits while bb can't say what its threads do", async () => {
    const world = makeWorld();
    const { call } = await run(world);
    const { threads } = world;
    Object.defineProperty(world, "threads", {
      configurable: true,
      get: () => {
        throw new Error("database is locked");
      },
    });
    await pass(90);
    expect(world.asked.stop).toBe(0);
    expect(await call("state")).toMatchObject({ state: "awake", use: "unread", sleepsAt: null });
    Object.defineProperty(world, "threads", { value: threads, writable: true });
    await pass(1);
    expect(world.asked.stop).toBe(1);
  });

  test("goes on counting after a restart", async () => {
    const world = makeWorld();
    const { restart } = await run(world);
    await pass(40);
    await restart();
    await pass(19);
    expect(world.asked.stop).toBe(0);
    await pass(2);
    expect(world.asked.stop).toBe(1);
  });

  test("a start at Google's console begins the hour too", async () => {
    const world = makeWorld();
    await run(world);
    await pass(30);
    world.vm = { status: "RUNNING", startedAt: Date.now() };
    await pass(59);
    expect(world.asked.stop).toBe(0);
    await pass(6);
    expect(world.asked.stop).toBe(1);
  });

  test("keeps to its time while it has the last look before a stop", async () => {
    const world = makeWorld();
    const { call } = await run(world);
    await pass(59);
    world.describe = () => Effect.never;
    await pass(1);
    expect(world.asked.describe).toBe(2);
    expect(await call("state")).toMatchObject({ state: "awake", sleepsAt: NOW + 60 * MINUTE });
  });

  test("says that a stop failed, and tries again five minutes later", async () => {
    const world = makeWorld();
    const { stop: works } = world;
    world.stop = () => fail("Permission denied");
    const { call } = await run(world);
    await pass(61);
    expect(await call("state")).toMatchObject({
      state: "awake",
      problem: { doing: "sleep", message: "Permission denied" },
    });
    await pass(3);
    expect(world.asked.stop).toBe(1);
    world.stop = works;
    await pass(3);
    expect(world.asked.stop).toBe(2);
    expect(await call("state")).toMatchObject({ state: "asleep", problem: null });
  });

  test("doesn't ask Google while the machine is in use, and hardly while it sleeps", async () => {
    const world = makeWorld();
    world.threads = [thread({ status: "active" })];
    await run(world);
    await pass(120);
    expect(world.asked.describe).toBe(1);
    world.vm = { status: "TERMINATED", startedAt: null };
    world.connected = false;
    await pass(1);
    expect(world.asked.describe).toBe(2);
    await pass(58);
    expect(world.asked.describe).toBe(3);
  });
});

describe("the button", () => {
  const asleep = () =>
    Object.assign(makeWorld(), {
      vm: { status: "TERMINATED", startedAt: NOW - 600 * MINUTE },
      connected: false,
    });

  test("opening bb doesn't wait for Google", async () => {
    const world = asleep();
    world.describe = () => Effect.never;
    const { call } = await run(world);
    expect(await call("state")).toMatchObject({ state: "checking" });
  });

  test("sends one start for many presses, and is awake once bb is connected", async () => {
    const world = asleep();
    const { start } = world;
    world.start = () => Effect.delay(start(), MINUTE);
    const { call } = await run(world);
    expect(await call("state")).toMatchObject({ state: "asleep" });
    const presses = await Promise.all([call("wake"), call("wake"), call("wake")]);
    expect(presses.map(({ state }) => state)).toEqual(["waking", "waking", "waking"]);
    await pass(1.5);
    // Google says it runs, and bb can't use it yet.
    expect(await call("wake")).toMatchObject({ state: "waking" });
    world.connected = true;
    expect(await call("wake")).toMatchObject({ state: "awake" });
    expect(world.asked.start).toBe(1);
    // The hour begins with the start, whatever happened before the machine slept.
    await pass(57);
    expect(world.asked.stop).toBe(0);
    await pass(4);
    expect(world.asked.stop).toBe(1);
  });

  test("says that a start failed, and can be pressed again", async () => {
    const world = asleep();
    const { start } = world;
    world.start = () => fail("The zone does not have enough resources");
    const { call } = await run(world);
    await call("wake");
    await settle();
    expect(await call("state")).toMatchObject({
      state: "asleep",
      problem: { doing: "wake", message: "The zone does not have enough resources" },
    });
    world.start = start;
    await call("wake");
    await settle();
    expect(await call("state")).toMatchObject({ state: "waking", problem: null });
  });

  test("says so when the machine runs and never connects, or Google can't be asked", async () => {
    const world = asleep();
    const { call, restart } = await run(world);
    await call("wake");
    await pass(6);
    expect(await call("state")).toMatchObject({ state: "unreachable" });
    world.describe = () => fail("Reauthentication is needed");
    await restart();
    expect(await call("check")).toMatchObject({
      state: "unknown",
      problem: { doing: "check", message: "Reauthentication is needed" },
    });
  });
});
