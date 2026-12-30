import { expect, test } from "vite-plus/test";
import {
  captainSession,
  fireRoutine as fireCaptainRoutine,
  queuedRow,
  report,
  sentTo,
  type CaptainHost,
} from "../../test/test-host.ts";

const KEY = "BBP-1";
const NOTICE = "Maintenance ended. Check report delivery";
const makeEvents = (text: string) =>
  Array.from({ length: 201 }, (_, i) => ({ type: "message", createdAt: i, data: { text } }));

const routineOf = (host: CaptainHost) =>
  host.server.store.allRoutines().find((r) => r.automationId)!;
const fireRoutine = (host: CaptainHost) => {
  const r = routineOf(host);
  return fireCaptainRoutine(host, r.id, r.automationId!);
};

/** Abort the matching write once, as a crash right before it would. */
async function abortOn(host: CaptainHost, when: string, fn: () => Promise<unknown>) {
  host
    .database()
    .exec(`CREATE TRIGGER tmp BEFORE ${when} BEGIN SELECT RAISE(ABORT,'lost write'); END`);
  try {
    await fn();
  } finally {
    host.database().exec("DROP TRIGGER tmp");
  }
}

/** A Captain with its default routines, and one idle Implement thread that owes a report. */
async function session() {
  const s = await captainSession({ tasks: [KEY], pokeDebounceMs: 60_000 });
  const { host, as } = s;
  const crew = await s.dispatch(KEY);
  host.updateThread(crew, { status: "idle" });
  const recover = () => as(["maintenance", "recover", "--json"]);
  const store = () => host.server.store.recovery;
  return {
    ...s,
    crew,
    store,
    recover,
    maintenance: async (on: boolean) =>
      expect((await as(["maintenance", on ? "on" : "off"])).exitCode).toBe(0),
    /** Recover, and return what it did. */
    ok: async (): Promise<{ sent: string[]; stopped: string[]; resumed: string[] }> => {
      const result = await recover();
      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    },
    fails: async (reason = "") => {
      const result = await recover();
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain(reason);
    },
    notices: () => sentTo(host, crew).filter((m) => m.text.includes(NOTICE)),
    notice: (threadId = crew) =>
      host
        .database()
        .prepare<[string], { kind: string; message: string; after_seq: number; ack_at: unknown }>(
          "SELECT * FROM cutover_recoveries WHERE thread_id=? AND kind LIKE 'report:%'",
        )
        .get(threadId),
  };
}

test("refuses in maintenance, and does nothing on a server that never had any", async () => {
  const s = await session();
  expect(await s.ok()).toEqual({ sent: [], stopped: [], resumed: [] });
  await s.maintenance(true);
  await s.fails("still in maintenance");
  expect(s.notices()).toEqual([]);
});

test("reminds crew once for each maintenance", async () => {
  const s = await session();
  for (const round of [1, 2]) {
    s.host.setNow(s.host.now() + 60_000);
    await s.maintenance(true);
    await s.maintenance(false);
    expect((await s.ok()).sent).toEqual([s.crew]);
    expect((await s.ok()).sent).toEqual([]);
    expect(s.notices()).toHaveLength(round);
  }
});

test("leaves crew the user stopped alone, tells the rest, and tells it once continued", async () => {
  const s = await session();
  const other = await s.dispatch(s.host.addTask("BBP-2").key);
  s.host.updateThread(other, { status: "idle" });
  await s.maintenance(true);
  await s.maintenance(false);
  s.host.stopThread(s.crew);
  // Unread is not a no: the first try holds it too, and goes on.
  s.host.eventsFail.add(s.crew);
  expect(await s.ok()).toMatchObject({ sent: [other], stopped: [s.crew] });
  s.host.eventsFail.clear();
  expect(await s.ok()).toMatchObject({ sent: [], stopped: [s.crew] });
  expect(s.notices()).toEqual([]);
  s.host.events
    .get(s.crew)!
    .push({ type: "client/turn/requested", createdAt: s.host.now(), data: {} });
  expect(await s.ok()).toMatchObject({ sent: [s.crew], stopped: [] });
});

test.each(["delivered", "pending", "missing"] as const)(
  "a report that is %s decides whether its crew hears",
  async (state) => {
    const s = await session();
    await s.maintenance(true);
    await s.maintenance(false);
    s.host.setNow(s.host.now() + 1_000);
    if (state !== "missing") await report(s.host, KEY, s.crew);
    if (state === "pending")
      s.host.database().exec("UPDATE crew_reports SET delivery_state='pending'");
    await s.ok();
    await s.ok();
    expect(s.notices()).toHaveLength(state === "delivered" ? 0 : 1);
  },
);

test("a busy session with 201 events retries from its saved cursor", async () => {
  const s = await session();
  await s.maintenance(true);
  await s.maintenance(false);
  s.host.events.set(s.crew, makeEvents("older"));
  s.host.sendFails.add(s.crew);
  await s.fails();
  const saved = s.notice()!;
  expect(saved).toMatchObject({ after_seq: 200, ack_at: null });
  // The same words before the cursor are no receipt.
  s.host.events.get(s.crew)![0]!.data = { text: saved.message };
  s.host.sendFails.clear();
  await s.ok();
  expect(s.notices()).toHaveLength(1);
});

test.each(["prior", "failed_exhausted", "queued"])(
  "only a new pending queue row proves receipt (%s)",
  async (state) => {
    const s = await session();
    await s.maintenance(true);
    await s.maintenance(false);
    const old = queuedRow("qm_old", "old", { kind: "turn" });
    s.host.queued.set(s.crew, [old]);
    s.host.sendFails.add(s.crew);
    await s.fails();
    const { message } = s.notice()!;
    const match = queuedRow(state === "prior" ? old.id : "qm_new", message, { kind: "turn" });
    if (state === "failed_exhausted") match.state = state;
    s.host.queued.set(s.crew, [match]);
    s.host.sendFails.clear();
    await s.ok();
    expect(s.notices()).toHaveLength(state === "queued" ? 0 : 1);
  },
);

test("skips a thread bb no longer has, and goes on to the others", async () => {
  const s = await session();
  const gone = await s.dispatch(s.host.addTask("BBP-2").key);
  s.host.updateThread(gone, { status: "idle" });
  await s.maintenance(true);
  await s.maintenance(false);
  const missing = Object.assign(new Error("HTTP 404: Thread not found"), { status: 404 });
  s.host
    .currentHarness()
    .sdk.stub("threads.queuedMessages.list", async ({ threadId }: { threadId: string }) => {
      if (threadId === gone) throw missing;
      return s.host.queued.get(threadId) ?? [];
    });
  expect((await s.ok()).sent).toEqual([s.crew]);
  expect(s.notice(gone)?.ack_at).toBeTypeOf("number");
  expect((await s.ok()).sent).toEqual([]);
});

test("a second maintenance on keeps the schedules the first one missed", async () => {
  const s = await session();
  await s.maintenance(true);
  await fireRoutine(s.host);
  const missed = s.store().missedSchedules();
  expect(missed).toHaveLength(1);
  s.host.setNow(s.host.now() + 5_000);
  await s.maintenance(true);
  expect(s.store().missedSchedules()).toEqual(missed);
});

test("a second maintenance off sends no second reminder", async () => {
  const s = await session();
  await s.maintenance(false);
  expect(s.host.server.store.maintenance()).toMatchObject({ enabled: false, at: null });
  expect(await s.ok()).toEqual({ sent: [], stopped: [], resumed: [] });
  await s.maintenance(true);
  await s.maintenance(false);
  const ended = s.host.server.store.maintenance();
  expect((await s.ok()).sent).toEqual([s.crew]);
  s.host.setNow(s.host.now() + 5_000);
  await s.maintenance(false);
  expect(s.host.server.store.maintenance()).toEqual(ended);
  expect((await s.ok()).sent).toEqual([]);
  expect(s.notices()).toHaveLength(1);
  // A new freeze is a new period, with a reminder of its own.
  await s.maintenance(true);
  s.host.setNow(s.host.now() + 5_000);
  await s.maintenance(false);
  expect((await s.ok()).sent).toEqual([s.crew]);
});

test("a missed sweep with nothing to do is settled, and the routines after it resume", async () => {
  const s = await captainSession({ tasks: [KEY] });
  const { host, captainId } = s;
  const routines = host.server.store.routinesOf(captainId);
  const fire = (r: (typeof routines)[number]) => fireCaptainRoutine(host, r.id, r.automationId!);
  const sweeps = routines.filter((r) => /^(Stuck crew|Rebase crew)/u.test(r.name));
  const rest = routines.filter((r) => !sweeps.includes(r));
  expect([sweeps.length, rest.length > 0]).toEqual([2, true]);
  const maintenance = async (word: string) =>
    (await s.asJson<{ resumed: string[] }>(["maintenance", word])).json;
  await maintenance("on");
  for (const r of [...sweeps, ...rest]) expect((await fire(r)).state).toBe("skipped");
  await maintenance("off");
  expect((await maintenance("recover")).resumed.sort()).toEqual(rest.map((r) => r.id).sort());
  expect(host.server.store.recovery.missedSchedules()).toEqual([]);
  const runs = () => sweeps.map((r) => host.server.store.routineRuns(r.id).length);
  const before = runs();
  expect((await maintenance("recover")).resumed).toEqual([]);
  expect(runs()).toEqual(before);
});

test("a routine skipped twice fires once", async () => {
  const s = await session();
  await s.maintenance(true);
  for (let i = 0; i < 2; i++) expect((await fireRoutine(s.host)).state).toBe("skipped");
  await s.maintenance(false);
  expect((await s.ok()).resumed).toEqual([routineOf(s.host).id]);
  expect((await s.ok()).resumed).toEqual([]);
});

test("a catch-up whose acknowledgement was lost sends no second wake", async () => {
  const s = await session();
  await s.maintenance(true);
  await fireRoutine(s.host);
  await s.maintenance(false);
  await abortOn(
    s.host,
    "UPDATE OF ack_at ON cutover_recoveries WHEN NEW.kind LIKE 'routine:%'",
    () => s.fails("lost write"),
  );
  const count = s.host.sent.length;
  await s.host.reload();
  expect(s.store().pending().recoveries).toBe(1);
  expect(s.store().missedSchedules()).toEqual([]);
  await s.ok();
  await s.ok();
  expect(s.store().pending().recoveries).toBe(0);
  expect(s.host.sent).toHaveLength(count);
});

test("a catch-up whose run was not recorded is found past the first page of events", async () => {
  const s = await session();
  await s.maintenance(true);
  await fireRoutine(s.host);
  await s.maintenance(false);
  await abortOn(s.host, "INSERT ON routine_runs WHEN NEW.status IN ('sent','queued')", () =>
    s.fails("lost write"),
  );
  const events = s.host.events.get(s.captainId)!;
  const receipt = events.pop()!;
  events.push(...makeEvents("other"), receipt);
  const count = s.host.sent.length;
  await s.host.reload();
  await s.ok();
  await s.ok();
  expect(s.host.sent).toHaveLength(count);
  expect(s.store().missedSchedules()).toEqual([]);
});

test.each([false, true])(
  "a skipped catch-up ignores the wake queued before maintenance (drained to history: %s)",
  async (drain) => {
    const s = await session();
    const { host, captainId } = s;
    const r = routineOf(host);
    host.busy.add(captainId);
    expect((await fireRoutine(host)).state).toBe("queued");
    const old = host.queued.get(captainId)![0]!;
    await s.maintenance(true);
    expect((await fireRoutine(host)).state).toBe("skipped");
    await s.maintenance(false);
    const kind = `routine:${r.id}:${s.store().missedSchedules()[0]!.missedRunId}`;
    for (let i = 0; i < 2; i++) {
      await s.fails("retry skipped routine");
      expect(s.store().notice(captainId, kind)).toBeUndefined();
    }
    host.busy.delete(captainId);
    host.queued.delete(captainId);
    if (drain)
      host.events.set(captainId, [
        ...(host.events.get(captainId) ?? []),
        { type: "message", createdAt: host.now(), data: { text: old.text } },
      ]);
    expect((await s.ok()).resumed).toEqual([r.id]);
    expect((await s.ok()).resumed).toEqual([]);
    expect(s.store().notice(captainId, kind)?.ack_at).toBeTypeOf("number");
  },
);
