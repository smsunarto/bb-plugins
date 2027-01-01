import { expect, test } from "vite-plus/test";
import {
  captainSession,
  fireRoutine as fireCaptainRoutine,
  sentTo,
  type CaptainHost,
} from "../../test/test-host.ts";

const KEY = "BBP-1";
const NOTICE = "Maintenance ended. Check report delivery";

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
