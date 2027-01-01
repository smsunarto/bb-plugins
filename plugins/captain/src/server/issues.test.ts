import { run } from "../../test/run.ts";
// These downstream tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: (await import("../../test/verified-round.ts")).verifiedRound,
}));
import { describe, expect, test, vi } from "vite-plus/test";
import {
  captainSession,
  expectCliOk,
  expectOne as only,
  seedIssueThread,
} from "../../test/test-host.ts";

const expectOne = (list: unknown[], fields: Record<string, unknown>) =>
  expect(only(list)).toMatchObject(fields);

type StatusRow = {
  state: string;
  thread: string | null;
  task?: string | null;
  head?: string | null;
  note: string;
};
type StatusJson = { cursor: string; rows: StatusRow[] };

async function issuesHost() {
  const s = await captainSession({
    tasks: [{ key: "BBP-1", title: "Bind me", status: "todo" }],
  });
  const { host, captainId, as, asJson, dispatch } = s;
  host.setNow(1_000);
  const task = host.tasks.tasks[0]!;
  const status = async (...extra: string[]) =>
    (await asJson<StatusJson>(["status", ...extra])).json;
  return Object.assign(s, {
    task,
    store: host.server.store,
    status,
    dispatchOne: (role = "Implement", extra?: string[]) => dispatch("BBP-1", role, extra),
    verdictOk: async (field: string, value: string, head?: string) => {
      const argv = ["verdict", "BBP-1", field, value];
      if (head) argv.push("--head", head);
      expectCliOk(await as(argv));
    },
    expectBinding: (tid: string, fields: Record<string, unknown>) =>
      expectOne(host.server.store.issueThreadsOf([tid]), fields),
    expectStatusRow: async (match: Record<string, unknown>, ...extra: string[]) =>
      expect((await status(...extra)).rows).toContainEqual(expect.objectContaining(match)),
    attachChild: (id: string, taskId: string, taskKey: string) => {
      host.addThread({ id, parentThreadId: captainId, status: "idle" });
      host.attach(taskId, id, "Implement");
      seedIssueThread(host.server.store, captainId, { threadId: id, taskId, taskKey });
    },
  });
}

describe("issue table invariants: unchanged reads and changed-since", () => {
  test("the second read of an unchanged crew writes nothing and prepares a constant number of statements", async () => {
    const { host, captainId, attachChild } = await issuesHost();
    const ids = Array.from({ length: 12 }, (_, i) => {
      const task = host.addTask(`BBP-${i + 2}`, { status: "todo" });
      const id = `thr_c${i + 2}`;
      attachChild(id, task.id, task.key);
      return id;
    });
    await run(host.server.issues.read(ids, captainId));
    const db = host.bb.storage.database();
    const prepare = vi.spyOn(db, "prepare");
    const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    prepare.mockClear();
    await run(host.server.issues.read(ids, captainId));
    const prepared = prepare.mock.calls.length;
    prepare.mockRestore();
    expect(changes()).toBe(before);
    expect(prepared).toBeLessThanOrEqual(4);
  });
});
