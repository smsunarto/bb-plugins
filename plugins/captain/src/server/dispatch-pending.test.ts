import { describe, expect, test, vi } from "vite-plus/test";
import { tasksBlocker } from "./crew.ts";
import type { TasksError } from "./tasks-client.ts";
import type { Failure } from "./tasks-v2-contract.ts";
import { firstResult, lastCrew, sleep } from "../../test/test-host.ts";
import { uuid, v2Session, type V2Fake } from "../../test/tasks-v2-fake.ts";

/** What dispatch says and does when Linear stumbles around a thread that exists. */

const KEY = "BBP-3";
const TASK = uuid(3);
const DISPATCH = `dispatch ${KEY} --role Implement --json`;
const DEADLINE_MS = 60;

type Refuses = (v2: V2Fake, method: string) => void;
const code =
  (value: Failure["error"]["code"]): Refuses =>
  (v2, method) =>
    v2.fail(method, value);
const REFUSALS: Record<string, Refuses> = {
  rate_limited: code("rate_limited"),
  aborted: code("aborted"),
  conflict: code("conflict"),
  "a timeout": (v2, method) => v2.hang(method),
};
/** Each call Captain makes to Linear after bb created the thread, and what then stays open. */
const STEPS = {
  v2GetTask: ["link", "status"],
  v2ListTaskThreads: ["link", "status"],
  v2TaskThreadsAttach: ["link", "status"],
  v2UpdateTask: ["status"],
} as const;
const cases = (Object.keys(STEPS) as (keyof typeof STEPS)[])
  .flatMap((step) => ["rate_limited", "aborted", "a timeout"].map((name) => [step, name] as const))
  // Somebody changed the task between Captain's read and its write.
  .concat([["v2UpdateTask", "conflict"]]);

async function setup() {
  const s = await v2Session({ tasksDeadlineMs: DEADLINE_MS });
  const { host, v2, captainId } = s;
  return {
    ...s,
    /** Refuse `method` from the moment the thread exists. */
    refuseAfterSpawn(method: string, name: string) {
      host.spawn.onSpawn = () => REFUSALS[name]!(v2, method);
    },
    allow() {
      host.spawn.onSpawn = undefined;
      v2.overrides.clear();
    },
    spawns: () => host.spawn.asked,
    /** The link, the status and the rung, as Linear and Captain hold them. */
    settled(thread: string) {
      const now = host.server.store;
      const links = v2.links.filter((l) => l.taskId === TASK && l.threadId === thread);
      return {
        links: links.map((l) => l.presetName),
        status: v2.tasks[0]!.status,
        delegate: v2.tasks[0]!.delegate,
        rungs: [now.crewRole(thread)?.rung, now.issueThreadsOf([thread])[0]?.rung],
        done: now.crewRole(thread)?.attachedAt != null,
        owned: now.ownsTask(captainId, TASK),
      };
    },
  };
}
const RIGHT = {
  links: ["Captain Implement · 1"],
  status: "in_progress",
  delegate: "app",
  rungs: [1, 1],
  done: true,
  owned: true,
};

describe("a thread that started is never failed", () => {
  test.each(cases)("%s refused with %s: names the thread", async (step, name) => {
    const s = await setup();
    s.refuseAfterSpawn(step, name);
    const res = await s.ok(DISPATCH);
    const thread = lastCrew(s.host);
    expect(firstResult(res)).toMatchObject({
      ok: true,
      state: "started",
      thread,
      pending: STEPS[step],
      pendingReason: expect.any(String),
    });
    // Asked again while Linear still refuses, it names that thread again.
    const again = firstResult(await s.ok(DISPATCH));
    expect(again).toMatchObject({ ok: true, state: "exists", thread, pending: STEPS[step] });
    expect(s.spawns()).toBe(1);
  });

  test("the text says who finishes it, and not to dispatch again", async () => {
    const s = await setup();
    s.refuseAfterSpawn("v2TaskThreadsAttach", "rate_limited");
    const { stdout } = await s.ok(DISPATCH.replace(" --json", ""));
    expect(stdout).toContain(`${lastCrew(s.host)}  Implement  started`);
    expect(stdout).toContain(`link to ${KEY} pending`);
    expect(stdout).toContain("Captain finishes it");
    expect(stdout).toContain("do not dispatch again");
    expect(stdout).not.toMatch(/failed|fix:/u);
  });
});

describe("the link, the status and the rung end up right", () => {
  test.each(cases)("%s refused with %s: after a reload, by itself", async (step, name) => {
    const s = await setup();
    s.refuseAfterSpawn(step, name);
    await s.run(DISPATCH.split(" "), s.captainId);
    const thread = lastCrew(s.host);
    s.allow();
    await s.reloadAndPass(1);
    expect(s.settled(thread)).toEqual(RIGHT);
    expect(s.spawns()).toBe(1);
  });

  test.each(cases)("%s refused with %s: by a rerun", async (step, name) => {
    const s = await setup();
    s.refuseAfterSpawn(step, name);
    await s.run(DISPATCH.split(" "), s.captainId);
    const thread = lastCrew(s.host);
    s.allow();
    const again = firstResult(await s.ok(DISPATCH));
    expect(again).toMatchObject({ state: "exists", thread, pending: [], rung: 1 });
    expect(s.settled(thread)).toEqual(RIGHT);
    expect(s.spawns()).toBe(1);
  });

  test.each(cases)("%s refused with %s: by --thread on it", async (step, name) => {
    const s = await setup();
    s.refuseAfterSpawn(step, name);
    await s.run(DISPATCH.split(" "), s.captainId);
    const thread = lastCrew(s.host);
    s.allow();
    const again = firstResult(await s.ok(`${DISPATCH} --thread ${thread}`));
    expect(again).toMatchObject({ state: "exists", thread, pending: [], rung: 1 });
    expect(s.settled(thread)).toEqual(RIGHT);
    await s.reloadAndPass(1);
    expect(s.settled(thread)).toEqual(RIGHT);
    expect(s.host.metadata.get(`${thread} captain`)).toMatchObject({ crew: { rung: 1 } });
  });
});

describe("a read whose data changed is read again", () => {
  /** Linear moves under the first `times` crew reads, as a watched banner sees it. */
  async function moving(kind: "reset" | "changed", times: number) {
    const s = await v2Session();
    const { v2, tasks, captainId } = s;
    let reads = 0;
    v2.intercept(async (method, input, next) => {
      if (method === "v2WatchChanges") {
        const reply = next() as { kind: string };
        return reply.kind === "unchanged"
          ? reply
          : { ...reply, kind, ...(kind === "changed" && { issueIds: [], workflowChanged: false }) };
      }
      if (method !== "v2CrewSnapshot" || reads++ >= times) return next();
      const page = next();
      const fills = v2.callsOf("v2ListTasks").length;
      v2.revision++;
      await vi.waitFor(() => expect(v2.callsOf("v2ListTasks").length).toBeGreaterThan(fills));
      await sleep(5);
      return page;
    });
    const stop = new AbortController();
    tasks.watchBinding(captainId, stop.signal, () => {});
    await vi.waitFor(() => expect(v2.calls).toContain("v2WatchChanges"));
    return {
      ...s,
      reads: () => reads,
      read: () => tasks.nativeCrew(["thr_a"]).finally(() => stop.abort()),
    };
  }

  test.each(["reset", "changed"] as const)("%s: twice, then it answers", async (kind) => {
    const s = await moving(kind, 2);
    expect((await s.read()).rows).toMatchObject([{ threadId: "thr_a" }]);
    expect(s.reads()).toBe(3);
  });

  test.each(["reset", "changed"] as const)(
    "%s without end: it stops, and says to retry shortly",
    async (kind) => {
      const s = await moving(kind, Infinity);
      const error = (await s.read().catch((e: unknown) => e)) as TasksError;
      const { reason, fix } = tasksBlocker(error);
      expect(fix).toBe("retry shortly");
      expect(reason).toContain("Captain cannot reach Linear right now");
      expect(s.reads()).toBe(3);
    },
  );
});
