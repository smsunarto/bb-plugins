import { vi, describe, expect, onTestFinished, test } from "vitest";
import { ANSWER_MAX_ATTEMPTS } from "./asks.ts";
import { REFUSED_MAX_ATTEMPTS, STALL_WAKE_AFTER_MS } from "./check.ts";
import { fingerprint } from "./served.ts";
import { COMMAND_ALLOWANCE_MS } from "./status.ts";
import { NOTICE } from "./store.ts";
import {
  writeDrive,
  captainSession,
  deferred,
  expectCliRefused,
  seedCrewRole,
  sentTo,
  sleep,
  type CaptainHost,
} from "../../test/test-host.ts";

const MINUTE = 60_000;
const PICK_ONE_ASK = [
  "ask",
  "Pick one",
  ..."--task BBPLUGINS-1 --option A --option B --detail Why.".split(" "),
];
const httpError = (msg: string, status: number) => Object.assign(new Error(msg), { status });

type StatusRow = { id: string; state: string; thread: string | null; note: string };

/** A Captain over bb-plugins with two tasks; its clock starts at 1s. */
async function checkHost() {
  const s = await captainSession({
    tasks: [
      { key: "BBPLUGINS-1", title: "Render PR images" },
      { key: "BBPLUGINS-2", title: "Fix the sidebar" },
    ],
  });
  const { host, captainId, run, as, asJson, dispatch, resolveConfig } = s;
  writeDrive(host, captainId, "repos/BBPLUGINS.md", "Repo: org/a");
  host.pushes.length = 0;
  const passAt = async (at: number) => {
    host.setNow(1_000 + at);
    const before = sentTo(host, captainId).length;
    const res = await host.server.check.pass();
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
  test("a busy crew clears only unsent notices for its current report marks", async () => {
    const { host, store, captainId, passAt } = await checkHost();
    for (const id of ["thr_resumed", "thr_notified"]) {
      host.addThread({ id, parentThreadId: captainId, status: "active" });
      seedCrewRole(store, captainId, { threadId: id, reportDueSince: 1000 });
      store.noticeFirstSeen(NOTICE.command(id, 1000), 2000);
      store.noticeFirstSeen(NOTICE.stall(id, 1000), 2000);
    }
    store.markNoticeSent(NOTICE.stall("thr_notified", 1000), 3000);
    store.noticeFirstSeen(NOTICE.stall("thr_resumed", 500), 600);
    expect(await passAt(MINUTE)).toMatchObject({ skipped: [], woke: [] });
    expect([
      store.noticeSeenAt(NOTICE.command("thr_resumed", 1000)),
      store.noticeSeenAt(NOTICE.command("thr_notified", 1000)),
      store.noticeSeenAt(NOTICE.stall("thr_resumed", 1000)),
      store.noticeSentAt(NOTICE.stall("thr_notified", 1000)),
      store.noticeSeenAt(NOTICE.stall("thr_resumed", 500)),
    ]).toEqual([null, null, null, 3000, 600]);
  });

  test("wakes once 15m after first seeing a stall across reload, and a tell moves the report-due mark for one new wake", async () => {
    const { host, as, idleCrew, passAt, noWakeAt } = await checkHost();
    const thread = await idleCrew("BBPLUGINS-1");
    await noWakeAt(2 * MINUTE, 2 * MINUTE + STALL_WAKE_AFTER_MS - 1);
    const due = await passAt(2 * MINUTE + STALL_WAKE_AFTER_MS);
    await noWakeAt(20 * MINUTE);
    await host.reload();
    await noWakeAt(30 * MINUTE);
    const msg = `[captain] stalled, no report since it fell due: BBPLUGINS-1 ${thread} Implement 15m · steer them with \`bb captain tell ${thread} --if-stalled --message-file <path>\``;
    expect(due.woke).toEqual([
      { threadId: expect.any(String), text: msg, mode: "steer-if-active" },
    ]);

    host.setNow(1_000 + 35 * MINUTE);
    await as(["tell", "BBPLUGINS-1", "--message", "Report what you have."]);
    await noWakeAt(36 * MINUTE);
    const secondWake = await passAt(36 * MINUTE + STALL_WAKE_AFTER_MS);
    await noWakeAt(75 * MINUTE);
    expect(secondWake.woke).toHaveLength(1);
    expect(secondWake.woke[0]?.text).toContain(`BBPLUGINS-1 ${thread} Implement 15m`);
  });

  test("a report wakes nobody from the check, and a thread seen working again restarts the clock", async () => {
    const { host, idleCrew, passAt, noWakeAt } = await checkHost();
    const [reporter, resumed] = [await idleCrew("BBPLUGINS-1"), await idleCrew("BBPLUGINS-2")];
    await passAt(MINUTE);
    host.setNow(1_000 + 5 * MINUTE);
    host.report("BBPLUGINS-1", reporter, "Final: done");
    host.updateThread(resumed, { status: "active" });
    await passAt(10 * MINUTE);
    host.updateThread(resumed, { status: "idle" });
    await noWakeAt(12 * MINUTE, MINUTE + STALL_WAKE_AFTER_MS + MINUTE);
    const due = await passAt(12 * MINUTE + STALL_WAKE_AFTER_MS);
    expect(due.woke).toHaveLength(1);
    expect(due.woke[0]?.text).toContain(resumed);
    expect(due.woke[0]?.text).not.toContain(reporter);
  });

  test("background agents wait without limit; background commands for 30 minutes, then the thread stalls", async () => {
    const { host, idleCrew, passAt, rowOf } = await checkHost();
    const [agents, commands] = [await idleCrew("BBPLUGINS-1"), await idleCrew("BBPLUGINS-2")];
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

  test("a child with no role row gets its preset's role, owing a report since it was created", async () => {
    const { host, store, captainId, passAt, rowOf } = await checkHost();
    host.addThread({ id: "thr_lost", parentThreadId: captainId, status: "idle", createdAt: 500 });
    host.attach(host.tasks.tasks[0]?.id ?? "", "thr_lost", "Review");
    await passAt(MINUTE);
    expect(store.crewRole("thr_lost")).toMatchObject({ role: "review", reportDueSince: 500 });
    expect((await rowOf("thr_lost"))?.state).toBe("stalled");
  });

  test("with Tasks down a pass writes no stall and wakes no one, and answers are still retried", async () => {
    const { host, store, captainId, idleCrew, passAt, noWakeAt, failPickOneAnswer } =
      await checkHost();
    const thread = await idleCrew("BBPLUGINS-1");
    await failPickOneAnswer();
    host.sendFails.delete(captainId);
    host.tasks.down = true;
    const down = await passAt(MINUTE);
    expect(down.skipped).toEqual([captainId]);
    expect(down.woke.map((m) => m.text)).toEqual([
      '[captain] a1 answered "A" · BBPLUGINS-1 Pick one',
    ]);
    await noWakeAt(MINUTE + 2 * STALL_WAKE_AFTER_MS);
    expect(store.noticeSeenAt(NOTICE.stall(thread, 1_000))).toBeNull();
    expect(store.ask("a1")?.answerDeliveredAt).toBe(1_000 + MINUTE);
  });
});

test.each([
  ["reaches errored crew by task and role", "failed", ["--role", "Implement"], 0],
  ["by task leaves completed attachments alone", "completed", [], 1],
] as const)("bb captain tell %s", async (_label, liveStatus, roleArgs, exitCode) => {
  const { host, captainId, as, idleCrew } = await checkHost();
  const threadId = await idleCrew("BBPLUGINS-1");
  host.updateThread(threadId, { status: "error" });
  host.tasks.taskThreads[0]!.liveStatus = liveStatus;
  const res = await as(["tell", "BBPLUGINS-1", ...roleArgs, "--message", "Resume."]);
  expect(res.exitCode, res.stdout).toBe(exitCode);
  expect(host.sent).toEqual(
    exitCode === 0
      ? [{ threadId, text: "Resume.", mode: "steer-if-active", senderThreadId: captainId }]
      : [],
  );
});

describe("bb captain tell --stalled", () => {
  test("steers only the stalled crew from the Captain and moves their report-due marks", async () => {
    const { host, store, captainId, as, idleCrew } = await checkHost();
    const [stalled, working] = [await idleCrew("BBPLUGINS-1"), await idleCrew("BBPLUGINS-2")];
    host.updateThread(working, { status: "active" });
    host.setNow(9_000);
    const told = await as([
      "tell",
      ..."--stalled --role Implement --message".split(" "),
      "Post your report.",
    ]);
    const mixed = await as(["tell", "BBPLUGINS-1", "--stalled", "--message", "Hi"]);
    expect(told.stdout).toBe(`${stalled}  told  BBPLUGINS-1  Implement\n`);
    expect(host.sent.map((m) => [m.threadId, m.senderThreadId])).toEqual([[stalled, captainId]]);
    expect(store.crewRole(stalled)?.reportDueSince).toBe(9_000);
    expect(store.crewRole(working)?.reportDueSince).toBe(1_000);
    expectCliRefused(mixed, "targets, --stalled and --all each name the crew");
  });
});

describe("answer retry, once-only pushes, cadence, and status rows", () => {
  test("retries a failed send with backoff, then a health row and one push; resolve retries past the cap", async () => {
    const { host, store, captainId, run, passAt, noWakeAt, rowOf, failPickOneAnswer, pushes } =
      await checkHost();
    await failPickOneAnswer();
    const attempts = () => store.ask("a1")?.deliveryAttempts;
    // Sends after 1, 2, 5 and 15 minutes, then 15 again, until the sixth.
    const schedule = [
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
    ] as const;
    for (const [m, tries, busy] of schedule) {
      const res = await passAt(m * MINUTE);
      expect([attempts(), res.busy], `${m}m`).toEqual([tries, busy]);
    }
    expect(await rowOf("a1")).toMatchObject({
      state: "health",
      note: 'answer "A" not delivered after 6 sends; retry: bb captain ask resolve a1',
    });
    expect(pushes()).toHaveLength(1);
    expect(pushes()[0]?.input).toMatchObject({ title: "Answer not delivered: Pick one" });

    host.sendFails.delete(captainId);
    await noWakeAt(120 * MINUTE);
    expect((await run(["ask", "resolve", "a1", "--answer", "A"])).stdout).toBe(
      "a1  answered  decision  BBPLUGINS-1  A\n",
    );
    expect(await rowOf("a1")).toBeUndefined();
  });

  test("a report Tasks gave up delivering pushes once and shows as undeliverable", async () => {
    const { host, idleCrew, passAt, rowOf, pushes } = await checkHost();
    const thread = await idleCrew("BBPLUGINS-1");
    host.report("BBPLUGINS-1", thread, "Final: done").delivery = {
      state: "undeliverable",
      reason: "gave up after 6 attempts",
    };
    await passAt(MINUTE);
    await passAt(2 * MINUTE);
    const body = `Plugins Captain · ${thread} · gave up after 6 attempts`;
    expect(pushes().map((p) => p.input)).toEqual([
      { title: "Report not delivered: BBPLUGINS-1", body, threadId: expect.any(String) },
    ]);
    expect((await rowOf(thread))?.state).toBe("undeliverable");
  });

  test("pass cadence flips idle->busy with live crew, and an errored Captain is a top health row", async () => {
    const { host, captainId, as, idleCrew, passAt } = await checkHost();
    expect((await passAt(MINUTE)).busy).toBe(false);
    await idleCrew("BBPLUGINS-1");
    expect((await passAt(2 * MINUTE)).busy).toBe(true);
    host.updateThread(captainId, { status: "error" });
    const [counts, first] = (await as(["status"])).stdout.trim().split("\n");
    expect(counts).toMatch(/^1 health · 1 stalled · cursor /u);
    expect(first).toMatch(new RegExp(`^${captainId}  health  Captain thread errored  `, "u"));
  });

  test("a ready task keeps its row after its crew are archived, until it is done", async () => {
    const { host, as, idleCrew } = await checkHost();
    const [impl, rev] = [await idleCrew("BBPLUGINS-1"), await idleCrew("BBPLUGINS-1", "Review")];
    host.report("BBPLUGINS-1", impl, "Final: done");
    host.report("BBPLUGINS-1", rev, "Final: 0 findings");
    await as(["verdict", "BBPLUGINS-1", "review", "skipped", "--reason", "docs", "--head", "abc"]);
    for (const t of [impl, rev]) host.updateThread(t, { archivedAt: 9_000 });
    const ready = async () =>
      (await as(["status"])).stdout.split("\n").filter((l) => l.startsWith("BBPLUGINS-1  ready"));
    expect(await ready()).toEqual(["BBPLUGINS-1  ready  review skipped @abc · in_review  0s"]);
    host.tasks.tasks.find((e) => e.key === "BBPLUGINS-1")!.status = "done";
    expect(await ready()).toEqual([]);
  });
});

describe("check service abort, 404/409 suppression and poke debounce", () => {
  test("check.start(signal) aborts promptly mid-flight when a read hangs", async () => {
    const { host } = await checkHost();
    const hold = deferred();
    host.threadHolds.list = hold.promise;
    const service = host.harness.behavior.runService("check");
    // Wait a microtask so `threads.list` is in flight.
    await sleep(20);
    const t0 = Date.now();
    service.controller.abort();
    await service.done;
    expect(Date.now() - t0).toBeLessThan(500);
    hold.resolve();
  });

  test("404 for a missing captain or crew thread cleans up served_instructions and stops retrying", async () => {
    const { host, store, captainId, idleCrew, passAt, noWakeAt, configure, configureCrew } =
      await checkHost();
    const crewId = await idleCrew("BBPLUGINS-1");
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
    const crewId = await idleCrew("BBPLUGINS-1");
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

test("pending forms and open asks never enter stall wakes or compatibility tell", async () => {
  const { as, idleCrew, host, passAt } = await checkHost();
  await idleCrew("BBPLUGINS-1");
  const form = await idleCrew("BBPLUGINS-2");
  host.updateThread(form, { hasPendingInteraction: true });
  expect((await as(PICK_ONE_ASK)).exitCode).toBe(0);
  await passAt(100000);
  expect((await passAt(2000000)).woke).toEqual([]);
  host.sent.length = 0;
  expect((await as(["tell", "--stalled", "--message", "Report"])).exitCode).toBe(0);
  expect(host.sent).toEqual([]);
});

test("named stall commands recheck eligibility while intentional tells remain available", async () => {
  const { host, idleCrew, passAt, as } = await checkHost();
  const ask = await idleCrew("BBPLUGINS-1"),
    form = await idleCrew("BBPLUGINS-2");
  await passAt(100000);
  expect((await passAt(2000000)).woke[0]?.text).toContain("--if-stalled");
  host.updateThread(form, { hasPendingInteraction: true });
  expect((await as(PICK_ONE_ASK)).exitCode).toBe(0);
  host.sent.length = 0;
  const nudge = () => as(["tell", ask, form, "--if-stalled", "--message", "Report"]);
  expect((await nudge()).exitCode).toBe(0);
  expect(host.sent).toEqual([]);
  host.updateThread(form, { hasPendingInteraction: false });
  expect((await nudge()).exitCode).toBe(0);
  expect(host.sent.map((x) => x.threadId)).toEqual([form]);
  expect((await as(["tell", ask, "--message", "Intentional"])).exitCode).toBe(0);
  expect(host.sent.at(-1)?.threadId).toBe(ask);
});

test.each([{ hasPendingInteraction: true }, { status: "active" as const }, { archivedAt: 10000 }])(
  "stall guard refreshes the thread after the last issues read: %o",
  async (patch) => {
    const { host, as, idleCrew } = await checkHost();
    const id = await idleCrew("BBPLUGINS-1");
    host.setNow(9000);
    const issues = host.server.issues;
    const read = issues.read.bind(issues);
    let count = 0;
    vi.spyOn(issues, "read").mockImplementation(async (...args) => {
      const result = await read(...args);
      if (++count === 2) host.updateThread(id, patch);
      return result;
    });
    host.sent.length = 0;
    const res = await as(["tell", id, "--if-stalled", "--message", "Report"]);
    expect(count).toBe(2);
    expect(res.stdout).toContain("skipped");
    expect(host.sent).toEqual([]);
  },
);
