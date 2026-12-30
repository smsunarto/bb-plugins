import { describe, expect, test, vi } from "vite-plus/test";
import {
  deferred,
  firstResult,
  lastCrew,
  newCaptain,
  runPasses,
  sentTexts,
  seedTaskOwner,
  writeDrive,
} from "../../test/test-host.ts";
import { refusal, uuid, v2Session } from "../../test/tasks-v2-fake.ts";
import { START_EXPIRY_MS } from "./store/starts.ts";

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

  /** A start bb refuses after Captain stopped waiting, while the clock runs. */
  async function refusedLate(fail = false) {
    const s = await setup();
    s.host.runClock();
    const gate = s.slowSpawn();
    expect(await s.dispatch()).toMatchObject(STARTING);
    if (fail) s.host.sendFails.add(s.captainId);
    gate.resolve(Promise.reject(refusedSpawn()));
    await vi.waitFor(() =>
      expect(s.store.crewStarts().map((start) => start.failure)).toEqual(
        fail ? ["no such model"] : [],
      ),
    );
    return s;
  }
  const WAKE = expect.stringMatching(
    /No Implement thread started for BBP-3: no such model\. Run `bb captain dispatch BBP-3 --role Implement`/u,
  );

  test("a refusal after Captain stopped waiting wakes it once", async () => {
    const s = await refusedLate();
    await s.reloadAndPass(3);
    expect(s.lost()).toEqual([WAKE]);
    expect(await s.dispatch()).toMatchObject({ state: "started" });
    expect(s.spawns()).toBe(2);
  });

  test("the wake for it fails, and the plugin reloads: sent once it can be", async () => {
    const s = await refusedLate(true);
    await s.passes(2);
    await s.reloadAndPass(2);
    expect(s.lost()).toEqual([]);
    s.host.sendFails.clear();
    await s.reloadAndPass(3);
    expect(s.lost()).toEqual([WAKE]);
    expect(s.now().crewStarts()).toEqual([]);
  });

  test("a rerun after the refusal starts a thread, and then nobody is woken", async () => {
    const s = await refusedLate(true);
    s.host.sendFails.clear();
    expect(await s.dispatch()).toMatchObject({ state: "started" });
    await s.passes(3);
    expect(s.lost()).toEqual([]);
    s.right(lastCrew(s.host));
  });

  test("bb lists the thread and then deletes it: starting until then, and one wake", async () => {
    const s = await setup();
    const gate = deferred();
    s.host.spawn.onSpawn = (id) => {
      s.host.updateThread(id, { status: "pending" });
      return gate.promise as Promise<void>;
    };
    expect(await s.dispatch()).toMatchObject(STARTING);
    const thread = lastCrew(s.host);
    await s.passes(2);
    expect(await s.dispatch()).toMatchObject(STARTING);
    expect(await s.dispatch(` --thread ${thread}`)).toMatchObject(STARTING);
    expect(await s.dispatch(` --again --thread ${thread}`)).toMatchObject(STARTING);
    s.v2.tasks.push({ ...s.v2.tasks[0]!, id: uuid(4), key: "BBP-4" });
    const elsewhere = await s.fail(`dispatch BBP-4 --role Implement --thread ${thread}`);
    expect(elsewhere.stderr).toContain(
      `bb is still starting ${thread} as the Implement thread for BBP-3; fix: retry shortly`,
    );
    s.host.addThread({ id: "thr_other", parentThreadId: s.captainId });
    expect(await s.dispatch(" --thread thr_other")).toMatchObject(STARTING);
    expect(s.store.crewRole("thr_other")).toBeNull();
    const { stdout } = await s.ok("status --all");
    expect(stdout).toMatch(/^1 starting · 1 idle · cursor/u);
    expect(stdout).toMatch(/BBP-3 {2}starting {2}- {2}Implement {2}bb has/u);
    expect(stdout).not.toContain(thread);
    expect(s.store.crewRole(thread)).toBeNull();
    s.host.threads.delete(thread);
    gate.resolve(Promise.reject(refusedSpawn()));
    await vi.waitFor(() => expect(s.store.crewStarts()).toEqual([]));
    await s.passes(2);
    expect(s.lost()).toEqual([WAKE]);
    expect(s.spawns()).toBe(1);
  });

  test.each(["thr_other", "itself"])(
    "bb runs the thread before Captain sees it, and --thread names %s: exists, one thread",
    async (named) => {
      const s = await setup();
      s.host.spawn.onSpawn = () => {
        s.host.threadFaults.list = new Error("list down");
        throw timeout();
      };
      expect(await s.dispatch()).toMatchObject(STARTING);
      s.host.threadFaults.list = null;
      const thread = lastCrew(s.host);
      s.host.updateThread(thread, { status: "active" });
      s.host.addThread({ id: "thr_other", parentThreadId: s.captainId });
      const id = named === "itself" ? thread : named;
      expect(await s.dispatch(` --thread ${id}`)).toMatchObject({ state: "exists", thread });
      expect(s.store.crewRole("thr_other")).toBeNull();
      expect(s.host.metadata.get(`${thread} captain`)).toMatchObject({ crew: { rung: 1 } });
      await s.passes();
      s.right(thread);
    },
  );

  test("a pass takes a started thread in before it plans its reads, and no thread of an unknown start", async () => {
    const s = await setup();
    s.host.spawn.onSpawn = () => {
      s.host.threadFaults.list = new Error("list down");
      throw timeout();
    };
    expect(await s.dispatch()).toMatchObject(STARTING);
    s.host.threadFaults.list = null;
    const thread = lastCrew(s.host);
    s.v2.calls = [];
    await s.passes();
    s.right(thread);
    expect(s.v2.callsOf("v2CrewSnapshot")).toEqual([]);
    const { crew } = s.host.metadata.get(`${thread} captain`) as { crew: object };
    s.host.addThread({ id: "thr_lost", parentThreadId: s.captainId });
    s.host.metadata.set("thr_lost captain", { crew: { ...crew, start: "ended" } });
    await s.passes(2);
    expect(s.store.crewRole("thr_lost")).toBeNull();
  });

  test("bb cannot read metadata while a start is open: status goes on, --thread says to rerun", async () => {
    const s = await setup();
    s.slowSpawn();
    expect(await s.dispatch()).toMatchObject(STARTING);
    s.host.addThread({ id: "thr_other", parentThreadId: s.captainId });
    const down = async () => {
      throw new Error("metadata down");
    };
    const { sdk } = s.host.harness.inspection;
    sdk.stub("threads.getPluginMetadata", down);
    expect((await s.fail(`${DISPATCH} --thread thr_other`)).stderr).toContain(
      "bb cannot confirm thr_other right now: metadata down; fix: rerun shortly",
    );
    sdk.stub("threads.experimental_listPluginMetadata", down);
    expect((await s.ok("status")).stdout).toContain("BBP-3  starting  ");
  });

  test("Adopt with a new task makes no issue for a thread that is still starting", async () => {
    const s = await setup();
    s.host.spawn.onSpawn = (id) => {
      s.host.updateThread(id, { status: "pending" });
      throw timeout();
    };
    expect(await s.dispatch()).toMatchObject(STARTING);
    const [thread, tasks] = [lastCrew(s.host), s.v2.tasks.length];
    const adopted = await s.adopt(thread, { kind: "new", projectKey: "BBP", title: "New" });
    expect(JSON.stringify(adopted)).toContain(`bb is still starting ${thread}`);
    expect(s.v2.tasks).toHaveLength(tasks);
  });

  test("a server fault with no thread to be seen yet is settled by the next pass", async () => {
    const s = await setup();
    s.host.spawn.beforeCreate = () => {
      s.host.threadFaults.list = new Error("list down");
      throw Object.assign(new Error("HTTP 502: bad gateway"), { status: 502 });
    };
    expect(await s.dispatch()).toMatchObject(STARTING);
    s.host.threadFaults.list = null;
    await s.passes(2);
    expect(s.lost()).toEqual([expect.stringContaining("HTTP 502: bad gateway")]);
    expect(s.store.crewStarts()).toEqual([]);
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
  async function unlinked(tasksDeadlineMs?: number) {
    const s = await setup(tasksDeadlineMs);
    s.v2.fail("v2TaskThreadsAttach", "rate_limited");
    expect(await s.dispatch()).toMatchObject({ state: "started", pending: ["link", "status"] });
    return {
      ...s,
      thread: lastCrew(s.host),
      tries: () => s.v2.callsOf("v2TaskThreadsAttach").length,
    };
  }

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
    const s = await unlinked(5_000);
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
    const thread = lastCrew(s.host);
    expect((await s.fail(FINAL, thread)).stderr).toContain(
      `bb cannot confirm ${thread} right now: list down; fix: rerun the same command shortly`,
    );
    s.host.threadFaults.list = null;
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
    expect(stderr).toContain("retry shortly; then rerun the same command");
    expect(s.store.pendingIntents()).toEqual([]);
  });

  test("the task is another Captain's by now: refused during an outage as without one", async () => {
    const s = await setup();
    await s.dispatch();
    const other = await newCaptain(s.host, ["--name", "Other", "--repo", "rampage"]);
    s.store.releaseTaskOwner(s.captainId, TASK);
    seedTaskOwner(s.store, other, TASK, "BBP-3");
    const online = await s.fail(FINAL, lastCrew(s.host));
    s.v2.fail("v2GetTaskByKey", "rate_limited");
    expect((await s.fail(FINAL, lastCrew(s.host))).stderr).toBe(online.stderr);
    expect(online.stderr).toContain("Other");
    expect(s.store.pendingIntents()).toEqual([]);
  });
});

describe("around an open start", () => {
  test("a task the user closes meanwhile stays closed", async () => {
    const s = await setup();
    s.host.spawn.onSpawn = () => void (s.v2.tasks[0]!.status = "done");
    expect(await s.dispatch()).toMatchObject({ state: "started", pending: [] });
    expect(s.v2.tasks[0]!.status).toBe("done");
  });

  test("switch-model waits for it, and archiving the Captain ends it", async () => {
    const s = await setup();
    const gate = s.slowSpawn();
    expect(await s.dispatch()).toMatchObject(STARTING);
    const model = ["--provider", "codex", "--model", "gpt-5.6-sol", "--reasoning", "high"];
    const plan = ["switch-model", "--captain", s.captainId, ...model, "--dry-run"];
    const { stdout, stderr } = await s.run(plan);
    expect(stdout + stderr).toContain(
      "bb has not said yet whether it started the implement thread for BBP-3",
    );
    // One that ran out blocks it no more, though its wake can not be sent.
    s.host.sendFails.add(s.captainId);
    s.host.setNow(s.host.now() + START_EXPIRY_MS);
    await s.passes();
    expect(s.store.crewStarts()).toHaveLength(1);
    const later = await s.run(plan);
    expect(later.stdout + later.stderr).not.toContain("bb has not said yet");
    s.host.sendFails.clear();
    await s.ok("archive");
    expect(s.store.crewStarts()).toEqual([]);
    gate.resolve(Promise.reject(refusedSpawn()));
    await s.passes(2);
    expect(s.lost()).toEqual([]);
  });

  test("a pass reads the metadata of newer threads alone, and the archived crew once", async () => {
    const s = await setup();
    s.v2.tasks.push({ ...s.v2.tasks[0]!, id: uuid(4), key: "BBP-4" });
    s.host.addThread({ id: "thr_old", parentThreadId: s.captainId, archivedAt: 1, createdAt: 1 });
    s.host.spawn.beforeCreate = () => {
      throw timeout();
    };
    await s.ok("dispatch BBP-3 BBP-4 --role Implement");
    s.host.setNow(s.host.now() + START_EXPIRY_MS);
    const { sdk } = s.host.harness.inspection;
    const from = sdk.calls.length;
    await s.passes();
    const calls = sdk.calls.slice(from).map(({ path, args }) => [path, JSON.stringify(args)]);
    const of = (path: string, text: string) =>
      calls.filter(([p, args]) => p === path && args!.includes(text)).length;
    expect(of("threads.list", '"archived":true')).toBe(1);
    expect(of("threads.list", '"archived":false')).toBe(1);
    expect(of("threads.experimental_listPluginMetadata", "thr_old")).toBe(0);
    expect(s.lost()).toHaveLength(2);
  });

  test("--thread refuses a fork with the same stamp, and a Review under way", async () => {
    const s = await setup();
    await s.dispatch();
    const stamp = s.host.metadata.get(`${lastCrew(s.host)} captain`)!;
    s.host.addThread({ id: "thr_fork", parentThreadId: s.captainId, originKind: "fork" });
    s.host.metadata.set("thr_fork captain", stamp);
    await s.passes();
    expect(s.store.crewRole("thr_fork")).toBeNull();
    expect((await s.fail(`${DISPATCH} --thread thr_fork`)).stderr).toContain("is a fork");
    writeDrive(s.host, s.captainId, "repos/BBP.md", "Repo: org/a");
    const review = "dispatch BBP-3 --role Review";
    await s.ok(`${review} --base-branch crew/x`);
    const again = await s.fail(`${review} --thread ${lastCrew(s.host)}`);
    expect(again.stderr).toContain("Review must start fresh");
  });

  test("a refusal before bb is asked reads as it does elsewhere", async () => {
    const s = await setup();
    s.v2.fail("v2ListComments", "rate_limited", 900);
    const [failed] = [firstResult(await s.fail(DISPATCH))];
    expect(failed).toMatchObject({
      state: "failed",
      blockers: [
        { fix: "retry after 900 ms", reason: expect.stringContaining("cannot reach Linear") },
      ],
    });
    expect(s.spawns()).toBe(0);
  });
});
