import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import { describe, expect, test } from "vitest";
import { ANSWER_MAX_ATTEMPTS } from "./asks.ts";
import { REFUSED_MAX_ATTEMPTS, STALL_WAKE_AFTER_MS } from "./check.ts";
import { fingerprint } from "./served.ts";
import { COMMAND_ALLOWANCE_MS } from "./status.ts";
import { NOTICE } from "./store.ts";
import { captainSession, deferred, type CaptainHost } from "../../test/test-host.ts";

const MINUTE = 60_000;
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const httpError = (message: string, status: number) =>
  Object.assign(new Error(message), { status });

/** A Captain over bb-plugins with two tasks; its clock starts at 1s. */
async function checkHost() {
  const session = await captainSession({
    tasks: [
      { key: "BBPLUGINS-1", title: "Render PR images" },
      { key: "BBPLUGINS-2", title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, as, asJson, dispatch } = session;
  host.pushes.length = 0;
  /** Dispatch one role, then let its first turn end: the thread is idle and owes a report. */
  async function idleCrew(key: string, role = "Implement"): Promise<string> {
    const thread = await dispatch(key, role);
    host.updateThread(thread, { status: "idle" });
    return thread;
  }
  /** Run one pass at `at` ms after the start, and return the messages the Captain got from it. */
  async function passAt(at: number) {
    host.setNow(1_000 + at);
    const before = host.sent.length;
    const result = await host.server.check.pass();
    return { ...result, woke: host.sent.slice(before).filter((m) => m.threadId === captainId) };
  }
  const rows = async () =>
    (
      await asJson<{ rows: { id: string; state: string; thread: string | null; note: string }[] }>([
        "status",
        "--all",
      ])
    ).json.rows;
  const openPickOne = () =>
    as([
      "ask",
      "Pick one",
      "--task",
      "BBPLUGINS-1",
      "--option",
      "A",
      "--option",
      "B",
      "--detail",
      "Why.",
    ]);
  const configure = (ctx: Parameters<typeof makePluginAgentConfigurationContext>[0]) =>
    host.harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext(ctx));
  const pushes = () => host.pushes.filter((p) => p.method === "notifications.send");
  return { ...session, idleCrew, passAt, rows, openPickOne, configure, pushes };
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
  test("a busy crew clears only unsent notices for its current report marks", async () => {
    const { host, captainId, passAt } = await checkHost();
    const { store } = host.server;
    for (const id of ["thr_resumed", "thr_notified"]) {
      host.addThread({ id, parentThreadId: captainId, status: "active" });
      store.putCrewRole({
        threadId: id,
        captainId,
        role: "implement",
        reportDueSince: 1000,
        contractSent: true,
      });
      store.noticeFirstSeen(NOTICE.command(id, 1000), 2000);
      store.noticeFirstSeen(NOTICE.stall(id, 1000), 2000);
    }
    store.markNoticeSent(NOTICE.stall("thr_notified", 1000), 3000);
    store.noticeFirstSeen(NOTICE.stall("thr_resumed", 500), 600);

    expect(await passAt(MINUTE)).toMatchObject({ skipped: [], woke: [] });
    expect(store.noticeSeenAt(NOTICE.command("thr_resumed", 1000))).toBeNull();
    expect(store.noticeSeenAt(NOTICE.command("thr_notified", 1000))).toBeNull();
    expect(store.noticeSeenAt(NOTICE.stall("thr_resumed", 1000))).toBeNull();
    expect(store.noticeSentAt(NOTICE.stall("thr_notified", 1000))).toBe(3000);
    expect(store.noticeSeenAt(NOTICE.stall("thr_resumed", 500))).toBe(600);
  });

  test("wakes the Captain once, 15 minutes after a pass first saw the stall, across a reload", async () => {
    const { host, idleCrew, passAt } = await checkHost();
    const thread = await idleCrew("BBPLUGINS-1");

    const first = await passAt(2 * MINUTE);
    const early = await passAt(2 * MINUTE + STALL_WAKE_AFTER_MS - 1);
    const due = await passAt(2 * MINUTE + STALL_WAKE_AFTER_MS);
    const later = await passAt(20 * MINUTE);
    await host.reload();
    const reloaded = await passAt(30 * MINUTE);

    expect([first.woke, early.woke, later.woke, reloaded.woke]).toEqual([[], [], [], []]);
    expect(due.woke).toEqual([
      {
        threadId: expect.any(String),
        text: `[captain] stalled, no report since it fell due: BBPLUGINS-1 ${thread} Implement 15m · steer them with \`bb captain tell --stalled --message-file <path>\``,
        mode: "steer-if-active",
      },
    ]);
  });

  test("a tell moves the report-due mark, so the next stall gets one wake of its own", async () => {
    const { host, as, idleCrew, passAt } = await checkHost();
    const thread = await idleCrew("BBPLUGINS-1");
    await passAt(MINUTE);
    const firstWake = await passAt(MINUTE + STALL_WAKE_AFTER_MS);

    host.setNow(1_000 + 20 * MINUTE);
    await as(["tell", "BBPLUGINS-1", "--message", "Report what you have."]);
    const seen = await passAt(21 * MINUTE);
    const secondWake = await passAt(21 * MINUTE + STALL_WAKE_AFTER_MS);
    const after = await passAt(60 * MINUTE);

    expect(firstWake.woke).toHaveLength(1);
    expect([seen.woke, after.woke]).toEqual([[], []]);
    expect(secondWake.woke).toHaveLength(1);
    expect(secondWake.woke[0]?.text).toContain(`BBPLUGINS-1 ${thread} Implement 15m`);
  });

  test("a report wakes nobody from the check, and a thread seen working again restarts the clock", async () => {
    const { host, idleCrew, passAt } = await checkHost();
    const reporter = await idleCrew("BBPLUGINS-1");
    const resumed = await idleCrew("BBPLUGINS-2");
    await passAt(MINUTE);
    host.setNow(1_000 + 5 * MINUTE);
    host.report("BBPLUGINS-1", reporter, "Final: done");
    host.updateThread(resumed, { status: "active" });
    await passAt(10 * MINUTE);
    host.updateThread(resumed, { status: "idle" });
    const seenAgain = await passAt(12 * MINUTE);
    const pastFirstClock = await passAt(MINUTE + STALL_WAKE_AFTER_MS + MINUTE);
    const due = await passAt(12 * MINUTE + STALL_WAKE_AFTER_MS);

    expect([seenAgain.woke, pastFirstClock.woke]).toEqual([[], []]);
    expect(due.woke).toHaveLength(1);
    expect(due.woke[0]?.text).toContain(resumed);
    expect(due.woke[0]?.text).not.toContain(reporter);
  });

  test("background agents wait without limit; background commands for 30 minutes, then the thread stalls", async () => {
    const { host, idleCrew, passAt, rows } = await checkHost();
    const agents = await idleCrew("BBPLUGINS-1");
    const commands = await idleCrew("BBPLUGINS-2");
    const base = {
      activePlanModeCount: 0,
      activeWorkflowCount: 0,
      activeBackgroundCommandCount: 1,
    };
    host.updateThread(agents, { activity: { ...base, activeBackgroundAgentCount: 1 } });
    host.updateThread(commands, { activity: { ...base, activeBackgroundAgentCount: 0 } });
    const state = async (thread: string) =>
      (await rows()).find((row) => row.thread === thread)?.state;

    await passAt(MINUTE);
    const before = await passAt(MINUTE + COMMAND_ALLOWANCE_MS - 1);
    const stateBefore = await state(commands);
    const spent = await passAt(MINUTE + COMMAND_ALLOWANCE_MS);
    const stateSpent = await state(commands);
    const wake = await passAt(MINUTE + COMMAND_ALLOWANCE_MS + STALL_WAKE_AFTER_MS);

    expect([before.woke, stateBefore]).toEqual([[], "waiting"]);
    expect([spent.woke, stateSpent]).toEqual([[], "stalled"]);
    expect(wake.woke).toHaveLength(1);
    expect(wake.woke[0]?.text).toContain(commands);
    expect(wake.woke[0]?.text).not.toContain(agents);
    expect(await state(agents)).toBe("waiting");
  });

  test("a child with no role row gets its preset's role, owing a report since it was created", async () => {
    const { host, captainId, passAt, rows } = await checkHost();
    host.addThread({ id: "thr_lost", parentThreadId: captainId, status: "idle", createdAt: 500 });
    host.attach(host.tasks.tasks[0]?.id ?? "", "thr_lost", "Review");

    await passAt(MINUTE);

    expect(host.server.store.crewRole("thr_lost")).toMatchObject({
      role: "review",
      reportDueSince: 500,
    });
    expect((await rows()).find((row) => row.thread === "thr_lost")?.state).toBe("stalled");
  });

  test("with Tasks down a pass writes no stall and wakes no one, and answers are still retried", async () => {
    const { host, captainId, run, idleCrew, passAt, openPickOne } = await checkHost();
    const thread = await idleCrew("BBPLUGINS-1");
    await openPickOne();
    host.sendFails.add(captainId);
    await run(["ask", "resolve", "a1", "--answer", "A"]);
    host.sendFails.delete(captainId);
    host.tasks.down = true;

    const down = await passAt(MINUTE);
    const stillDown = await passAt(MINUTE + 2 * STALL_WAKE_AFTER_MS);

    expect(down.skipped).toEqual([captainId]);
    expect(down.woke.map((m) => m.text)).toEqual([
      '[captain] a1 answered "A" · BBPLUGINS-1 Pick one',
    ]);
    expect(stillDown.woke).toEqual([]);
    expect(host.server.store.noticeSeenAt(NOTICE.stall(thread, 1_000))).toBeNull();
    expect(host.server.store.ask("a1")?.answerDeliveredAt).toBe(1_000 + MINUTE);
  });
});

const TELL_ERRORED_CASES = [
  ["reaches errored crew by task and role", "failed", ["--role", "Implement"], 0],
  ["by task leaves completed attachments alone", "completed", [], 1],
] as const;

test.each(TELL_ERRORED_CASES)(
  "bb captain tell %s",
  async (_label, liveStatus, roleArgs, exitCode) => {
    const { host, captainId, as, idleCrew } = await checkHost();
    const threadId = await idleCrew("BBPLUGINS-1");
    host.updateThread(threadId, { status: "error" });
    host.tasks.taskThreads[0]!.liveStatus = liveStatus;

    const result = await as(["tell", "BBPLUGINS-1", ...roleArgs, "--message", "Resume."]);
    expect(result.exitCode, result.stdout).toBe(exitCode);
    expect(host.sent).toEqual(
      exitCode === 0
        ? [{ threadId, text: "Resume.", mode: "steer-if-active", senderThreadId: captainId }]
        : [],
    );
  },
);

describe("bb captain tell --stalled", () => {
  test("steers only the stalled crew from the Captain and moves their report-due marks", async () => {
    const { host, captainId, as, idleCrew } = await checkHost();
    const stalled = await idleCrew("BBPLUGINS-1");
    const working = await idleCrew("BBPLUGINS-2");
    host.updateThread(working, { status: "active" });
    host.setNow(9_000);

    const told = await as([
      "tell",
      "--stalled",
      "--role",
      "Implement",
      "--message",
      "Post your report.",
    ]);
    const mixed = await as(["tell", "BBPLUGINS-1", "--stalled", "--message", "Hi"]);

    expect(told.stdout).toBe(`${stalled}  told  BBPLUGINS-1  Implement\n`);
    expect(host.sent.map((m) => m.threadId)).toEqual([stalled]);
    expect(host.sent[0]?.senderThreadId).toBe(captainId);
    expect(host.server.store.crewRole(stalled)?.reportDueSince).toBe(9_000);
    expect(host.server.store.crewRole(working)?.reportDueSince).toBe(1_000);
    expect(mixed.exitCode).toBe(1);
    expect(mixed.stderr).toContain("targets, --stalled and --all each name the crew");
  });
});

describe("the answer retry", () => {
  test("retries a failed send with backoff, then a health row and one push; resolve retries past the cap", async () => {
    const { host, captainId, run, passAt, rows, openPickOne, pushes } = await checkHost();
    await openPickOne();
    host.pushes.length = 0;
    host.sendFails.add(captainId);
    await run(["ask", "resolve", "a1", "--answer", "A"]);
    const attempts = () => host.server.store.ask("a1")?.deliveryAttempts;

    const log: [number, number | undefined, boolean][] = [];
    for (const minute of [0.5, 1, 2, 3, 7, 8, 22, 23, 37, 38, 90]) {
      const { busy } = await passAt(minute * MINUTE);
      log.push([minute, attempts(), busy]);
    }
    const health = (await rows()).find((row) => row.id === "a1");
    host.sendFails.delete(captainId);
    const quiet = await passAt(120 * MINUTE);
    const resolved = await run(["ask", "resolve", "a1", "--answer", "A"]);

    // Sends after 1, 2, 5 and 15 minutes, then 15 again, until the sixth.
    expect(log).toEqual([
      [0.5, 1, true],
      [1, 2, true],
      [2, 2, true],
      [3, 3, true],
      [7, 3, true],
      [8, 4, true],
      [22, 4, true],
      [23, 5, true],
      [37, 5, true],
      [38, ANSWER_MAX_ATTEMPTS, false],
      [90, ANSWER_MAX_ATTEMPTS, false],
    ]);
    expect(health).toMatchObject({
      state: "health",
      note: 'answer "A" not delivered after 6 sends; retry: bb captain ask resolve a1',
    });
    expect(pushes()).toHaveLength(1);
    expect(pushes()[0]?.input).toMatchObject({ title: "Answer not delivered: Pick one" });
    expect(quiet.woke).toEqual([]);
    expect(resolved.stdout).toBe("a1  answered  decision  BBPLUGINS-1  A\n");
    expect((await rows()).find((row) => row.id === "a1")).toBeUndefined();
  });
});

describe("once-only pushes", () => {
  test("a report Tasks gave up delivering pushes once and shows as undeliverable", async () => {
    const { host, idleCrew, passAt, rows, pushes } = await checkHost();
    const thread = await idleCrew("BBPLUGINS-1");
    host.report("BBPLUGINS-1", thread, "Final: done").delivery = {
      state: "undeliverable",
      reason: "gave up after 6 attempts",
    };

    await passAt(MINUTE);
    await passAt(2 * MINUTE);

    expect(pushes().map((p) => p.input)).toEqual([
      {
        title: "Report not delivered: BBPLUGINS-1",
        body: `Plugins Captain · ${thread} · gave up after 6 attempts`,
        threadId: expect.any(String),
      },
    ]);
    expect((await rows()).find((row) => row.thread === thread)?.state).toBe("undeliverable");
  });
});

describe("the pass cadence", () => {
  test("idle with no crew and no answer to retry; busy while a Captain has live crew", async () => {
    const { idleCrew, passAt } = await checkHost();
    expect((await passAt(MINUTE)).busy).toBe(false);
    await idleCrew("BBPLUGINS-1");
    expect((await passAt(2 * MINUTE)).busy).toBe(true);
  });
});

describe("status health and ready rows", () => {
  test("an errored Captain thread is a health row at the top", async () => {
    const { host, captainId, as, idleCrew } = await checkHost();
    await idleCrew("BBPLUGINS-1");
    host.updateThread(captainId, { status: "error" });

    const [counts, first] = (await as(["status"])).stdout.trim().split("\n");
    expect(counts).toMatch(/^1 health · 1 stalled · cursor /u);
    expect(first).toMatch(new RegExp(`^${captainId}  health  Captain thread errored  `, "u"));
  });

  test("a ready task keeps its row after its crew are archived, until it is done", async () => {
    const { host, as, idleCrew } = await checkHost();
    const implementer = await idleCrew("BBPLUGINS-1");
    const reviewer = await idleCrew("BBPLUGINS-1", "Review");
    host.report("BBPLUGINS-1", implementer, "Final: done");
    host.report("BBPLUGINS-1", reviewer, "Final: 0 findings");
    await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", "abc"]);
    for (const thread of [implementer, reviewer]) host.updateThread(thread, { archivedAt: 9_000 });
    const ready = (stdout: string) =>
      stdout.split("\n").filter((line) => line.startsWith("BBPLUGINS-1  ready"));

    const archived = await as(["status"]);
    host.tasks.tasks.find((e) => e.key === "BBPLUGINS-1")!.status = "done";
    const done = await as(["status"]);

    expect(ready(archived.stdout)).toEqual([
      "BBPLUGINS-1  ready  review passed @abc · in_review  0s",
    ]);
    expect(ready(done.stdout)).toEqual([]);
  });
});

describe("check service abort, 404/409 suppression and poke debounce", () => {
  test("check.start(signal) aborts promptly mid-flight when a read hangs", async () => {
    const { host } = await checkHost();
    const hold = deferred();
    host.threadHolds.list = hold.promise;

    const service = host.harness.behavior.runService("check");
    // Wait a microtask so `threads.list` is in flight.
    await delay(20);
    const startedAbort = Date.now();
    service.controller.abort();
    await service.done;

    expect(Date.now() - startedAbort).toBeLessThan(500);
    hold.resolve();
  });

  test("404 for a missing captain or crew thread cleans up served_instructions and stops retrying", async () => {
    const { host, captainId, idleCrew, passAt, configure } = await checkHost();
    const crewId = await idleCrew("BBPLUGINS-1");
    await configure({
      thread: { id: captainId },
      pluginMetadata: { captain: { name: "Plugins" } },
    });
    await configure({
      thread: { id: crewId, parentThreadId: captainId },
      project: { id: "proj_plugins" },
    });
    mutateServed(host, captainId);
    mutateServed(host, crewId);

    // Captain thread vanished -> threads.get returns 404; crew send returns 404.
    host.threads.delete(captainId);
    host.threadFaults.send = httpError("Thread not found", 404);

    await passAt(MINUTE);
    expect(host.server.store.servedOf([captainId, crewId])).toEqual([]);

    // Next pass sends nothing and logs no further errors for them.
    const logsBefore = host.logs().length;
    host.threadFaults.send = null;
    expect((await passAt(2 * MINUTE)).woke).toEqual([]);
    expect(host.logs().slice(logsBefore)).toEqual([]);
  });

  test("409 refusal backs off exponentially, caps retries, and re-arms on thread.active or configure", async () => {
    const { host, captainId, idleCrew, passAt, configure } = await checkHost();
    const crewId = await idleCrew("BBPLUGINS-1");
    const crewCtx = {
      thread: { id: crewId, parentThreadId: captainId },
      project: { id: "proj_plugins" },
    };
    const sentToCrew = (before: number) =>
      host.sent
        .slice(before)
        .filter((m) => m.threadId === crewId)
        .map((m) => m.threadId);
    await configure(crewCtx);
    mutateServed(host, crewId);

    host.threadFaults.send = httpError("Provider codex is disabled", 409);
    const refusalLogs = () =>
      host.logs().filter((e) => e.message.includes(`instruction change for ${crewId} refused`));

    for (const [atMs, count] of [
      // Attempt 1 at t=0 -> nextAt = 1m
      [0, 1],
      // Before 1m: suppressed.
      [30_000, 1],
      // Attempt 2 at t=1m -> nextAt = 1m + 2m = 3m
      [1 * MINUTE, 2],
      // At t=2m: still suppressed.
      [2 * MINUTE, 2],
      // Drive through remaining attempts up to cap (3m, 7m, 15m, 31m -> attempts 3,4,5,6).
      [3 * MINUTE, 3],
      [7 * MINUTE, 4],
      [15 * MINUTE, 5],
      [31 * MINUTE, REFUSED_MAX_ATTEMPTS],
      // Well after backoff, still capped.
      [200 * MINUTE, REFUSED_MAX_ATTEMPTS],
    ] as const) {
      await passAt(atMs);
      expect(refusalLogs(), `at ${atMs}ms`).toHaveLength(count);
    }

    // Clear 409 and re-arm via thread.active -> sends on next pass.
    host.threadFaults.send = null;
    await host.harness.behavior.emitThreadEvent("thread.active", {
      thread: host.threads.get(crewId) as never,
    });
    const beforeSend = host.sent.length;
    await passAt(201 * MINUTE);
    expect(sentToCrew(beforeSend)).toEqual([crewId]);

    // Also verify configure re-arms a refused thread.
    mutateServed(host, crewId);
    host.threadFaults.send = httpError("Thread environment is unavailable", 409);
    await passAt(202 * MINUTE);
    const countAfterOne = refusalLogs().length;
    host.threadFaults.send = null;
    await configure(crewCtx);
    const beforeRearm = host.sent.length;
    await passAt(202 * MINUTE + 1_000);
    expect(refusalLogs()).toHaveLength(countAfterOne);
    expect(sentToCrew(beforeRearm)).toEqual([crewId]);
  });

  test("poke() debounces a burst of crew thread events into one follow-up pass", async () => {
    const { host, captainId } = await captainSession({ pokeDebounceMs: 40 });
    const service = host.harness.behavior.runService("check");
    try {
      // Wait for initial pass to settle into idle sleep.
      await delay(40);
      const readsAfterStart = host.threadLists.length;

      // Unrelated thread event does not poke.
      const unrelated = host.addThread({ id: "thr_other", parentThreadId: null });
      await host.harness.behavior.emitThreadEvent("thread.created", { thread: unrelated as never });
      await delay(70);
      expect(host.threadLists.length).toBe(readsAfterStart);

      // Burst of 3 events for this Captain's crew coalesces into a single pass.
      const child = host.addThread({ id: "thr_child", parentThreadId: captainId });
      for (const [event, payload] of [
        ["thread.created", { thread: child }],
        ["thread.failed", { thread: child, error: "boom" }],
        ["experimental_thread.parentChanged", { thread: child }],
      ] as const) {
        await host.harness.behavior.emitThreadEvent(event, payload as never);
      }

      await delay(90);
      expect(host.threadLists.length - readsAfterStart).toBe(1);
    } finally {
      service.controller.abort();
      await service.done;
    }
  });
});
