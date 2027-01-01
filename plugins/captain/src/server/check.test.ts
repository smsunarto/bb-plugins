import { describe, expect, onTestFinished, test } from "vite-plus/test";
import { REFUSED_MAX_ATTEMPTS, STALL_WAKE_AFTER_MS } from "./check.ts";
import { fingerprint } from "./served.ts";
import { COMMAND_ALLOWANCE_MS } from "./status.ts";
import { NOTICE } from "./store.ts";
import {
  writeDrive,
  captainSession,
  sentTo,
  sleep,
  type CaptainHost,
  runPass,
} from "../../test/test-host.ts";

const MINUTE = 60_000;
const PICK_ONE_ASK = [
  "ask",
  "Pick one",
  ..."--task BBP-1 --option A --option B --detail Why.".split(" "),
];
const httpError = (msg: string, status: number) => Object.assign(new Error(msg), { status });

type StatusRow = { id: string; state: string; thread: string | null; note: string };

/** A Captain over bb-plugins with two tasks; its clock starts at 1s. */
async function checkHost() {
  const s = await captainSession({
    tasks: [
      { key: "BBP-1", title: "Render PR images" },
      { key: "BBP-2", title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, run, as, asJson, dispatch, resolveConfig } = s;
  writeDrive(host, captainId, "repos/BBP.md", "Repo: org/a");
  host.pushes.length = 0;
  const passAt = async (at: number) => {
    host.setNow(1_000 + at);
    const before = sentTo(host, captainId).length;
    const res = await runPass(host);
    return { ...res, woke: sentTo(host, captainId).slice(before) };
  };
  return Object.assign(s, {
    store: host.server.store,
    /** Dispatch one role, then let its first turn end: the thread is idle and owes a report. */
    async idleCrew(key: string, role = "Implement") {
      const thread = await dispatch(key, role);
      host.updateThread(thread, { status: "idle" });
      return thread;
    },
    /** Run one pass at `at` ms after the start, and return the messages the Captain got from it. */
    passAt,
    noWakeAt: async (...times: number[]) => {
      for (const at of times) expect((await passAt(at)).woke).toEqual([]);
    },
    rowOf: async (id: string) =>
      (await asJson<{ rows: StatusRow[] }>(["status", "--all"])).json.rows.find(
        (r) => r.thread === id || r.id === id,
      ),
    failPickOneAnswer: async () => {
      await as(PICK_ONE_ASK);
      host.pushes.length = 0;
      host.sendFails.add(captainId);
      await run(["ask", "resolve", "a1", "--answer", "A"]);
    },
    configure: resolveConfig,
    configureCrew: (id: string) =>
      resolveConfig({ thread: { id, parentThreadId: captainId }, project: { id: "proj_plugins" } }),
    pushes: () => host.pushes.filter((p) => p.method === "notifications.send"),
  });
}

function mutateServed(host: CaptainHost, threadId: string) {
  const [row] = host.server.store.servedOf([threadId]);
  if (row === undefined) throw new Error(`no served row for ${threadId}`);
  const text = `${row.text}\n(older)`;
  host.server.store.swapServed(threadId, row.fingerprint, {
    text,
    fingerprint: fingerprint(text),
    servedAt: row.servedAt,
  });
}

describe("the stall wake", () => {
  test("background agents wait without limit; background commands for 30 minutes, then the thread stalls", async () => {
    const { host, idleCrew, passAt, rowOf } = await checkHost();
    const [agents, commands] = [await idleCrew("BBP-1"), await idleCrew("BBP-2")];
    const base = {
      activePlanModeCount: 0,
      activeWorkflowCount: 0,
      activeBackgroundCommandCount: 1,
    };
    host.updateThread(agents, { activity: { ...base, activeBackgroundAgentCount: 1 } });
    host.updateThread(commands, { activity: { ...base, activeBackgroundAgentCount: 0 } });

    await passAt(MINUTE);
    expect((await passAt(MINUTE + COMMAND_ALLOWANCE_MS - 1)).woke).toEqual([]);
    expect((await rowOf(commands))?.state).toBe("waiting");
    expect((await passAt(MINUTE + COMMAND_ALLOWANCE_MS)).woke).toEqual([]);
    expect((await rowOf(commands))?.state).toBe("stalled");
    const wake = await passAt(MINUTE + COMMAND_ALLOWANCE_MS + STALL_WAKE_AFTER_MS);
    expect(wake.woke).toHaveLength(1);
    expect(wake.woke[0]?.text).toContain(commands);
    expect(wake.woke[0]?.text).not.toContain(agents);
    expect((await rowOf(agents))?.state).toBe("waiting");
  });

  test("with Tasks down a pass writes no stall and wakes no one, and answers are still retried", async () => {
    const { host, store, captainId, idleCrew, passAt, noWakeAt, failPickOneAnswer } =
      await checkHost();
    const thread = await idleCrew("BBP-1");
    await failPickOneAnswer();
    host.sendFails.delete(captainId);
    host.tasks.down = true;
    const down = await passAt(MINUTE);
    expect(down.skipped).toEqual([captainId]);
    expect(down.woke.map((m) => m.text)).toEqual(['[captain] a1 answered "A" · BBP-1 Pick one']);
    await noWakeAt(MINUTE + 2 * STALL_WAKE_AFTER_MS);
    expect(store.noticeSeenAt(NOTICE.stall(thread, 1_000))).toBeNull();
    expect(store.ask("a1")?.answerDeliveredAt).toBe(1_000 + MINUTE);
  });
});

describe("check service abort, 404/409 suppression and poke debounce", () => {
  test("404 for a missing captain or crew thread cleans up served_instructions and stops retrying", async () => {
    const { host, store, captainId, idleCrew, passAt, noWakeAt, configure, configureCrew } =
      await checkHost();
    const crewId = await idleCrew("BBP-1");
    await configure({
      thread: { id: captainId },
      pluginMetadata: { captain: { name: "Plugins" } },
    });
    await configureCrew(crewId);
    mutateServed(host, captainId);
    mutateServed(host, crewId);
    // Captain thread vanished -> threads.get returns 404; crew send returns 404.
    host.threads.delete(captainId);
    host.threadFaults.send = httpError("Thread not found", 404);
    await passAt(MINUTE);
    expect(store.servedOf([captainId, crewId])).toEqual([]);
    // Next pass sends nothing and logs no further errors for them.
    const logsBefore = host.logs().length;
    host.threadFaults.send = null;
    await noWakeAt(2 * MINUTE);
    expect(host.logs().slice(logsBefore)).toEqual([]);
  });

  test("409 refusal backs off exponentially, caps retries, and re-arms on thread.active or configure", async () => {
    const { host, idleCrew, passAt, configureCrew } = await checkHost();
    const crewId = await idleCrew("BBP-1");
    const expectSentAt = async (atMs: number) => {
      const before = sentTo(host, crewId).length;
      await passAt(atMs);
      expect(sentTo(host, crewId).slice(before)).toHaveLength(1);
    };
    await configureCrew(crewId);
    mutateServed(host, crewId);
    host.threadFaults.send = httpError("Provider codex is disabled", 409);
    const refusalLogs = () =>
      host.logs().filter((e) => e.message.includes(`instruction change for ${crewId} refused`));

    // Attempt 1 at t=0 -> nextAt=1m; before 1m suppressed; attempt 2 at 1m -> nextAt=3m; at 2m suppressed;
    // attempts 3..6 at 3m, 7m, 15m, 31m; well after backoff, still capped.
    const steps = [
      [0, 1],
      [30_000, 1],
      [1 * MINUTE, 2],
      [2 * MINUTE, 2],
      [3 * MINUTE, 3],
      [7 * MINUTE, 4],
      [15 * MINUTE, 5],
      [31 * MINUTE, REFUSED_MAX_ATTEMPTS],
      [200 * MINUTE, REFUSED_MAX_ATTEMPTS],
    ] as const;
    for (const [atMs, count] of steps) {
      await passAt(atMs);
      expect(refusalLogs(), `at ${atMs}ms`).toHaveLength(count);
    }
    // Clear 409 and re-arm via thread.active -> sends on next pass.
    host.threadFaults.send = null;
    await host.emitThread("thread.active", host.threads.get(crewId)!);
    await expectSentAt(201 * MINUTE);
    // Also verify configure re-arms a refused thread.
    mutateServed(host, crewId);
    host.threadFaults.send = httpError("Thread environment is unavailable", 409);
    await passAt(202 * MINUTE);
    const countAfterOne = refusalLogs().length;
    host.threadFaults.send = null;
    await configureCrew(crewId);
    await expectSentAt(202 * MINUTE + 1_000);
    expect(refusalLogs()).toHaveLength(countAfterOne);
  });

  test("poke() debounces a burst of crew thread events into one follow-up pass", async () => {
    const { host, captainId } = await captainSession({ pokeDebounceMs: 40 });
    const service = host.harness.behavior.runService("check");
    onTestFinished(async () => (service.controller.abort(), await service.done));
    // Wait for initial pass to settle into idle sleep.
    await sleep(40);
    const readsAfterStart = host.sdkCalls("threads.list").length;
    // Unrelated thread event does not poke.
    const unrelated = host.addThread({ id: "thr_other", parentThreadId: null });
    await host.emitThread("thread.created", unrelated);
    await sleep(70);
    expect(host.sdkCalls("threads.list").length).toBe(readsAfterStart);
    // Burst of 3 events for this Captain's crew coalesces into a single pass.
    const child = host.addThread({ id: "thr_child", parentThreadId: captainId });
    for (const [ev, extra] of [
      ["thread.created"],
      ["thread.failed", { error: "boom" }],
      ["experimental_thread.parentChanged"],
    ] as const)
      await host.emitThread(ev, child, extra);
    await sleep(90);
    expect(host.sdkCalls("threads.list").length - readsAfterStart).toBe(1);
  });
});
