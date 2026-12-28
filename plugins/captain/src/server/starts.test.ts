import { describe, expect, test, vi } from "vitest";
import {
  deferred,
  firstResult,
  lastCrew,
  runPasses,
  sentTexts,
  sleep,
} from "../../test/test-host.ts";
import { refusal, uuid, v2Session } from "../../test/tasks-v2-fake.ts";
import { START_EXPIRY_MS } from "./starts.ts";

/** One dispatch makes one thread, however late or lost bb's answer to the spawn is. */

const TASK = uuid(3);
const DISPATCH = "dispatch BBP-3 --role Implement --json";
const STARTING = {
  ok: true,
  state: "starting",
  thread: null,
  pending: ["thread", "link", "status"],
  pendingReason: expect.stringContaining("bb has not confirmed the thread"),
};

const timeout = () =>
  Object.assign(new Error("Request timed out after 75000ms"), { name: "BbRequestTimeoutError" });

/** bb's answer to a request it turns down. */
const refusedSpawn = () => Object.assign(new Error("no such model"), { status: 422 });

async function setup(tasksDeadlineMs = 60) {
  const s = await v2Session({ tasksDeadlineMs, spawnDeadlineMs: 40 });
  const { host, v2, captainId } = s;
  const store = () => host.server.store;
  return {
    ...s,
    now: store,
    /** bb's server holds the next request at its own checks until released or refused. */
    slowSpawn() {
      const gate = deferred();
      host.spawn.beforeCreate = () => {
        host.spawn.beforeCreate = undefined;
        return gate.promise as Promise<void>;
      };
      return gate;
    },
    dispatch: async (extra = "") => firstResult(await s.ok(DISPATCH + extra)),
    spawns: () => host.spawn.asked,
    lost: () => sentTexts(host, captainId).filter((text) => text.includes("No Implement thread")),
    right(thread: string) {
      expect(v2.links.filter((l) => l.taskId === TASK && l.threadId === thread)).toHaveLength(1);
      expect(v2.tasks[0]).toMatchObject({ status: "in_progress", delegate: "app" });
      expect(store().crewRole(thread)).toMatchObject({ rung: 1, attachedAt: expect.any(Number) });
      expect(store().crewStarts()).toEqual([]);
    },
  };
}

describe("bb creates the thread after Captain stopped waiting", () => {
  test("dispatch says starting, not failed; a rerun starts nothing; Captain finishes it", async () => {
    const s = await setup();
    const gate = s.slowSpawn();
    expect(await s.dispatch()).toMatchObject(STARTING);
    expect(await s.dispatch()).toMatchObject(STARTING);
    expect(await s.dispatch(" --dry-run")).toMatchObject(STARTING);
    const text = (await s.ok(DISPATCH.replace(" --json", ""))).stdout;
    expect(text).toContain("thread pending");
    expect(text).toContain("do not dispatch again");
    await s.passes(2);
    expect([s.spawns(), s.lost()]).toEqual([1, []]);
    gate.resolve();
    await vi.waitFor(() => expect(s.store.crewStarts()).toEqual([]));
    const thread = lastCrew(s.host);
    expect(await s.dispatch(" --dry-run")).toMatchObject({ state: "exists", thread });
    await s.passes();
    s.right(thread);
    expect(await s.dispatch()).toMatchObject({ state: "exists", thread, pending: [], rung: 1 });
    expect(s.spawns()).toBe(1);
  });

  test("the plugin reloaded meanwhile: the background check takes the thread in", async () => {
    const s = await setup();
    const gate = s.slowSpawn();
    expect(await s.dispatch()).toMatchObject(STARTING);
    await s.host.reload();
    expect(await s.dispatch()).toMatchObject(STARTING);
    gate.resolve();
    await vi.waitFor(() => expect(lastCrew(s.host)).not.toBe(""));
    await s.passes();
    s.right(lastCrew(s.host));
    expect(s.spawns()).toBe(1);
  });

  test.each([
    ["bb's own time limit", timeout],
    ["a cut connection", () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    ["an unreadable reply", () => new SyntaxError("Unexpected end of JSON input")],
  ])("the answer is lost to %s but the thread is there: started, by name", async (_, fault) => {
    const s = await setup();
    s.host.spawn.onSpawn = () => {
      throw fault();
    };
    const first = await s.dispatch();
    expect(first).toMatchObject({ state: "started", thread: lastCrew(s.host), pending: [] });
    s.right(lastCrew(s.host));
  });

  test("bb's server fails after it made the thread: started, by name", async () => {
    const s = await setup();
    s.host.spawn.onSpawn = () => {
      throw Object.assign(new Error("HTTP 500: provider crashed"), { status: 500 });
    };
    expect(await s.dispatch()).toMatchObject({ state: "started", thread: lastCrew(s.host) });
    s.right(lastCrew(s.host));
  });

  test("two dispatches at once start one thread", async () => {
    const s = await setup();
    const gate = s.slowSpawn();
    const both = await Promise.all([s.dispatch(), s.dispatch()]);
    expect(both).toMatchObject([STARTING, STARTING]);
    gate.resolve();
    await vi.waitFor(() => expect(s.store.crewStarts()).toEqual([]));
    expect(await Promise.all([s.dispatch(), s.dispatch()])).toMatchObject([
      { state: "exists", thread: lastCrew(s.host) },
      { state: "exists", thread: lastCrew(s.host) },
    ]);
    expect(s.spawns()).toBe(1);
  });

  test("--again asks for another thread on purpose, and both are kept", async () => {
    const s = await setup();
    const gate = s.slowSpawn();
    expect(await s.dispatch()).toMatchObject(STARTING);
    const second = (await s.dispatch(" --again"))!;
    expect(second).toMatchObject({ state: "started", pending: [] });
    gate.resolve();
    await vi.waitFor(() => expect(s.store.crewStarts()).toEqual([]));
    await s.passes();
    s.right(lastCrew(s.host));
    s.right(String(second["thread"]));
  });
});

describe("bb creates no thread", () => {
  test("a refusal at once is failed, and leaves nothing behind", async () => {
    const s = await setup();
    s.host.spawn.mode = "refuse";
    expect(firstResult(await s.fail(DISPATCH))).toMatchObject({ state: "failed", thread: null });
    expect(s.store.crewStarts()).toEqual([]);
    s.host.spawn.mode = "ok";
    expect(await s.dispatch()).toMatchObject({ state: "started" });
  });

  test("a refusal after Captain stopped waiting wakes it once, also after a reload", async () => {
    const s = await setup();
    const gate = s.slowSpawn();
    expect(await s.dispatch()).toMatchObject(STARTING);
    gate.resolve(Promise.reject(refusedSpawn()));
    await vi.waitFor(() => expect(s.store.crewStarts()[0]?.failure).toBe("no such model"));
    await s.reloadAndPass(3);
    expect(s.lost()).toEqual([expect.stringMatching(/started for BBP-3: no such model\. Run/u)]);
    expect(await s.dispatch()).toMatchObject({ state: "started" });
    expect(s.spawns()).toBe(2);
  });

  test("a rerun after the late refusal starts a thread, and nobody is woken", async () => {
    const s = await setup();
    const gate = s.slowSpawn();
    await s.dispatch();
    gate.resolve(Promise.reject(refusedSpawn()));
    await vi.waitFor(() => expect(s.store.crewStarts()[0]?.failure).toBe("no such model"));
    expect(await s.dispatch()).toMatchObject({ state: "started" });
    await s.passes(2);
    expect(s.lost()).toEqual([]);
    s.right(lastCrew(s.host));
  });

  test("a cut connection is no refusal: starting, and a rerun starts nothing", async () => {
    const s = await setup();
    s.host.spawn.beforeCreate = () => {
      throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    };
    expect(await s.dispatch()).toMatchObject(STARTING);
    expect(await s.dispatch()).toMatchObject(STARTING);
    expect(s.spawns()).toBe(1);
  });

  test("no answer at all: after ten minutes the Captain is woken once", async () => {
    const s = await setup();
    s.slowSpawn();
    await s.dispatch();
    s.host.setNow(s.host.now() + START_EXPIRY_MS - 1);
    await s.reloadAndPass();
    expect(await s.dispatch()).toMatchObject(STARTING);
    expect(s.lost()).toEqual([]);
    s.host.setNow(s.host.now() + 1);
    await s.passes(3);
    expect(s.lost()).toHaveLength(1);
    expect(s.now().crewStarts()).toEqual([]);
    expect(await s.dispatch()).toMatchObject({ state: "started" });
  });
});

describe("the background check", () => {
  /** A dispatched thread whose link Linear refuses. */
  async function unlinked(retryAfterMs: number | null = null, tasksDeadlineMs?: number) {
    const s = await setup(tasksDeadlineMs);
    s.v2.fail("v2TaskThreadsAttach", "rate_limited", retryAfterMs);
    expect(await s.dispatch()).toMatchObject({ state: "started", pending: ["link", "status"] });
    return {
      ...s,
      thread: lastCrew(s.host),
      tries: () => s.v2.callsOf("v2TaskThreadsAttach").length,
    };
  }

  test("does not ask Linear again for the link while the wait it asked for lasts", async () => {
    const s = await unlinked(400);
    s.v2.calls = [];
    await s.passes(3);
    expect([s.tries(), s.v2.callsOf("v2ListTaskThreads").length]).toEqual([0, 0]);
    s.v2.overrides.clear();
    await sleep(420);
    await s.passes();
    s.right(s.thread);
  });

  test("leaves crew the user stopped alone; a rerun does too", async () => {
    const s = await unlinked();
    s.host.stopThread(s.thread);
    s.v2.overrides.clear();
    const tries = s.tries();
    await s.passes(2);
    expect(s.tries()).toBe(tries);
    expect((await s.fail(DISPATCH)).stdout).toContain("the user stopped it");
    expect([s.tries(), s.spawns()]).toEqual([tries, 1]);
  });

  test("--thread on it is refused while the user has stopped it", async () => {
    const s = await unlinked();
    s.host.stopThread(s.thread);
    s.v2.overrides.clear();
    const tries = s.tries();
    expect((await s.fail(`${DISPATCH} --thread ${s.thread}`)).stderr).toContain(
      "the user stopped it",
    );
    expect(s.tries()).toBe(tries);
  });

  test("a rerun while a pass links the thread starts nothing", async () => {
    const s = await unlinked(null, 5_000);
    const gate = s.v2.defer("v2TaskThreadsAttach");
    const pass = runPasses(s.host);
    const tries = s.tries();
    await vi.waitFor(() => expect(s.tries()).toBeGreaterThan(tries));
    const rerun = s.dispatch();
    s.v2.overrides.clear();
    gate.resolve(refusal("aborted"));
    await pass;
    expect(await rerun).toMatchObject({ state: "exists", thread: s.thread });
    s.right(s.thread);
    expect(s.spawns()).toBe(1);
  });

  test("a task released before its link stays released", async () => {
    const s = await unlinked();
    s.now().releaseTaskOwner(s.captainId, TASK);
    s.v2.overrides.clear();
    await s.passes();
    expect(s.now().ownsTask(s.captainId, TASK)).toBe(false);
    expect(s.v2.tasks[0]!.delegate ?? null).toBeNull();
    expect(s.v2.links.some((l) => l.threadId === s.thread)).toBe(true);
  });
});

describe("a crew thread reports before its link exists", () => {
  const FINAL = ["report", "BBP-3", "--body", "Final: done early"];
  const OUTAGE = ["v2GetTaskByKey", "v2GetTask", "v2CreateComment", "v2TaskThreadsAttach"];
  type S = Awaited<ReturnType<typeof setup>>;
  const wakes = (s: S) =>
    sentTexts(s.host, s.captainId).filter((text) => text.includes("Final: done early"));
  const posted = (s: S) => s.v2.comments.filter((c) => c.body.includes("Final: done early"));

  test("Linear takes the comment: posted, and the Captain is woken once", async () => {
    const s = await setup();
    s.v2.fail("v2TaskThreadsAttach", "rate_limited");
    await s.dispatch();
    const thread = lastCrew(s.host);
    expect((await s.ok(FINAL, thread)).stdout).toContain("  reported  ");
    s.v2.overrides.clear();
    await s.reloadAndPass();
    expect([wakes(s).length, posted(s).length]).toEqual([1, 1]);
    s.right(thread);
  });

  test.each(["rate_limited", "aborted", "a timeout"] as const)(
    "Linear refuses all with %s: kept through a reload, posted once, one wake",
    async (name) => {
      const s = await setup();
      const refuse = (method: string) =>
        name === "a timeout" ? s.v2.hang(method) : s.v2.fail(method, name);
      s.host.spawn.onSpawn = () => OUTAGE.forEach(refuse);
      expect(await s.dispatch()).toMatchObject({ state: "started", pending: ["link", "status"] });
      s.host.spawn.onSpawn = undefined;
      const thread = lastCrew(s.host);
      for (let i = 0; i < 2; i++) {
        const kept = await s.ok(FINAL, thread);
        expect(kept.stdout).toContain("  kept  ");
        expect(kept.stdout).toContain("do not report again");
      }
      expect([wakes(s), s.store.pendingIntents().length]).toEqual([[], 1]);
      await s.reloadAndPass();
      expect(wakes(s)).toEqual([]);
      s.v2.overrides.clear();
      await s.passes(3);
      expect([wakes(s).length, posted(s).length]).toEqual([1, 1]);
      s.right(thread);
      // The same report once more finds the first.
      await s.ok(FINAL, thread);
      expect([wakes(s).length, posted(s).length]).toEqual([1, 1]);
    },
  );

  test("a thread bb has not confirmed yet reports: recorded first, by its open start alone", async () => {
    const s = await setup();
    // The lookup after the lost answer fails too, so only the thread itself knows.
    s.host.spawn.onSpawn = () => {
      s.host.threadFaults.list = new Error("list down");
      throw timeout();
    };
    expect(await s.dispatch()).toMatchObject(STARTING);
    s.host.threadFaults.list = null;
    const thread = lastCrew(s.host);
    expect(s.store.crewRole(thread)).toBeNull();
    s.host.addThread({ id: "thr_forged", parentThreadId: s.captainId });
    s.host.metadata.set("thr_forged captain", {
      crew: {
        ...(s.host.metadata.get(`${thread} captain`) as { crew: object }).crew,
        start: "another",
      },
    });
    await s.fail(FINAL, "thr_forged");
    await s.ok(FINAL, thread);
    expect(wakes(s)).toHaveLength(1);
    await s.passes();
    s.right(thread);
  });

  test("with a file: refused with the reason while Linear is out", async () => {
    const s = await setup();
    await s.dispatch();
    s.v2.fail("v2GetTaskByKey", "rate_limited");
    s.host.harness.inspection.sdk.stub("files.read", async () => ({
      contentEncoding: "utf8",
      content: "txt",
    }));
    const { stderr } = await s.fail([...FINAL, "--attach", "/proof.txt"], lastCrew(s.host));
    expect(stderr).toContain("its files go to Linear first");
    expect(stderr).toContain("rerun the same command shortly");
    expect(s.store.pendingIntents()).toEqual([]);
  });

  test("a kept report counts as one: the idle thread is not stalled", async () => {
    const s = await setup();
    await s.dispatch();
    const thread = lastCrew(s.host);
    s.v2.fail("v2CreateComment", "rate_limited");
    await s.ok(FINAL, thread);
    s.host.updateThread(thread, { status: "idle" });
    await s.passes();
    s.host.setNow(s.host.now() + 20 * 60_000);
    await s.passes();
    expect(sentTexts(s.host, s.captainId).filter((text) => text.includes("stalled"))).toEqual([]);
    expect((await s.ok("status --all")).stdout).toContain("report kept until Linear takes it");
  });
});
