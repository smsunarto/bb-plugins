import { run } from "../../test/run.ts";
// These downstream tests start after Review verification. rounds.test.ts exercises the CLI gate.
vi.mock(import("./rounds.ts"), async (original) => ({
  ...(await original()),
  verifyRound: async () => ({ classified: undefined, commit: async () => {} }),
}));
import { describe, expect, test, vi } from "vite-plus/test";
import {
  captainSession,
  writeDrive,
  expectCliOk,
  expectOne as only,
  seedIssueThread,
} from "../../test/test-host.ts";

const HEAD = "c".repeat(40);
const iso = (at: number) => new Date(at).toISOString();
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

describe("writes keep Linear in step and fill Captain's tables", () => {
  test.each([
    [
      "dispatch links the thread in Linear and binds it in issue_threads with role and rung",
      false,
      "Implement",
      "Captain Implement · 1",
      { role: "implement", rung: 1, attachedAt: 2_000 },
    ],
    [
      "dispatch --thread links an existing thread in Linear and binds it",
      true,
      "Review",
      "Review",
      { role: "review", rung: null },
    ],
  ] as const)("%s", async (_name, existing, role, presetName, extra) => {
    const { host, captainId, task, dispatchOne, expectBinding } = await issuesHost();
    host.setNow(2_000);
    if (existing) {
      writeDrive(host, captainId, "repos/BBP.md", "Repo: org/a");
      host.addThread({ id: "thr_side", status: "idle", environmentBranchName: "feature" });
    }
    const threadId = await dispatchOne(role, existing ? ["--thread", "thr_side"] : undefined);
    if (existing) expect(threadId).toBe("thr_side");
    expect(host.tasks.taskThreads).toContainEqual(
      expect.objectContaining({ taskId: task.id, threadId, presetName }),
    );
    expectBinding(threadId, {
      threadId,
      taskId: task.id,
      taskKey: "BBP-1",
      captainId,
      presetName,
      source: "dispatch",
      ...extra,
    });
  });

  test("verdict records the tuple in issue_verdicts, moves the task to in_review, and a rerun keeps its time", async () => {
    const { host, store, captainId, task, rpc, dispatchOne, verdictOk, expectStatusRow } =
      await issuesHost();
    await dispatchOne();
    host.setNow(3_000);
    await verdictOk("review", "passed", HEAD);
    host.setNow(4_000);
    await verdictOk("triage", "reproduced");
    const verdicts = () => store.verdictsOf([task.id]).get(task.id);
    const row = (field: string, value: string, head: string | null, at: number) => ({
      taskId: task.id,
      taskKey: "BBP-1",
      field,
      value,
      head,
      writtenAt: iso(at),
      recordedAt: at,
    });
    expect(task.status).toBe("in_review");
    expect(verdicts()).toEqual([
      row("review", "passed", HEAD, 3_000),
      row("triage", "reproduced", null, 4_000),
    ]);
    await expectStatusRow({ state: "ready", head: HEAD });
    const listed = await rpc<{ tasks: { key: string; ready: boolean }[] }>("tasks", { captainId });
    expect(listed.tasks.map((t) => [t.key, t.ready])).toEqual([["BBP-1", true]]);
    // A rerun with the same value and head keeps the first written time; a new head takes a new one.
    host.setNow(5_000);
    await verdictOk("review", "passed", HEAD);
    expect(verdicts()?.[0]).toMatchObject({ writtenAt: iso(3_000), recordedAt: 5_000 });
    const next = "e".repeat(40);
    await verdictOk("review", "passed", next);
    expect(verdicts()?.[0]).toMatchObject({ head: next, writtenAt: iso(5_000) });
  });
});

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

  test("status --since includes a task whose verdict changed after the cutoff", async () => {
    const { host, task, dispatchOne, status, verdictOk, expectStatusRow } = await issuesHost();
    host.setNow(20_000);
    task.status = "in_review";
    host.updateThread(await dispatchOne(), { status: "idle" });
    const { cursor } = await status();
    host.setNow(30_000);
    await verdictOk("review", "passed", HEAD);
    await expectStatusRow({ state: "ready", task: "BBP-1" }, "--since", cursor);
  });
});
