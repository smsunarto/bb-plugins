import { describe, expect, test } from "vite-plus/test";
import {
  deferred,
  firstResult,
  lastCrew,
  newCaptain,
  sentTexts,
  seedTaskOwner,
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

describe("a crew thread reports before its link exists", () => {
  const FINAL = ["report", "BBP-3", "--body", "Final: done early"];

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
});
