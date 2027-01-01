import { describe, expect, test } from "vite-plus/test";
import type { Failure } from "./tasks-v2-contract.ts";
import { firstResult, lastCrew } from "../../test/test-host.ts";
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

describe("the link, the status and the rung end up right", () => {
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
