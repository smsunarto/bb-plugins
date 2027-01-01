import { describe, expect, test, vi } from "vite-plus/test";
import {
  deferred,
  firstResult,
  lastCrew,
  newCaptain,
  sentTexts,
  seedTaskOwner,
  writeDrive,
} from "../../test/test-host.ts";
import { uuid, v2Session } from "../../test/tasks-v2-fake.ts";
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

describe("bb creates no thread", () => {
  const WAKE = expect.stringMatching(
    /No Implement thread started for BBP-3: no such model\. Run `bb captain dispatch BBP-3 --role Implement`/u,
  );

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
});

describe("a crew thread reports before its link exists", () => {
  const FINAL = ["report", "BBP-3", "--body", "Final: done early"];
  type S = Awaited<ReturnType<typeof setup>>;
  const wakes = (s: S) =>
    sentTexts(s.host, s.captainId).filter((text) => text.includes("Final: done early"));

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
});
