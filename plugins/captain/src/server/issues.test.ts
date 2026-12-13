import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { createIssues, DETACHED } from "./issues.ts";
import { openStore } from "./store.ts";
import { captainSession, deferred } from "../../test/test-host.ts";

const HEAD = "c".repeat(40);
const iso = (at: number) => new Date(at).toISOString();
const expectOne = (list: unknown[], fields: Record<string, unknown>) =>
  expect(list).toEqual([expect.objectContaining(fields)]);

type StatusJson = {
  cursor: string;
  rows: {
    state: string;
    thread: string | null;
    task?: string | null;
    head?: string | null;
    note: string;
  }[];
};

async function issuesHost() {
  const s = await captainSession({
    tasks: [{ key: "BBPLUGINS-1", title: "Bind me", status: "todo" }],
  });
  s.host.setNow(1_000);
  const task = s.host.tasks.tasks[0]!;
  return {
    ...s,
    task,
    dispatchOne: (role = "Implement", extra?: string[]) => s.dispatch("BBPLUGINS-1", role, extra),
    status: async (...extra: string[]) => (await s.asJson<StatusJson>(["status", ...extra])).json,
    verdictOk: async (field: string, value: string, head?: string) => {
      const res = await s.as([
        "verdict",
        "BBPLUGINS-1",
        field,
        value,
        ...(head ? ["--head", head] : []),
      ]);
      expect(res.exitCode, res.stdout).toBe(0);
    },
    expectAttached: (threadId: string, presetName: string) =>
      expect(s.host.tasks.taskThreads).toContainEqual(
        expect.objectContaining({ taskId: task.id, threadId, presetName }),
      ),
    expectBinding: (threadId: string, fields: Record<string, unknown>) =>
      expectOne(s.host.server.store.issueThreadsOf([threadId]), fields),
    expectStatusRow: async (match: Record<string, unknown>, ...extra: string[]) =>
      expect((await s.asJson<StatusJson>(["status", ...extra])).json.rows).toContainEqual(
        expect.objectContaining(match),
      ),
    attachChild: (id: string, presetName: string, createdAt?: number, taskId = task.id) => {
      s.host.addThread({
        id,
        parentThreadId: s.captainId,
        status: "idle",
        ...(createdAt !== undefined && { createdAt }),
      });
      s.host.attach(taskId, id, presetName);
    },
  };
}

describe("writes keep Tasks in step and fill Captain's tables", () => {
  test("dispatch attaches the thread in Tasks and binds it in issue_threads with role and rung", async () => {
    const { host, captainId, dispatchOne, expectAttached, expectBinding, task } =
      await issuesHost();
    host.setNow(2_000);
    const threadId = await dispatchOne();
    expectAttached(threadId, "Captain Implement · 1");
    expectBinding(threadId, {
      threadId,
      taskId: task.id,
      taskKey: "BBPLUGINS-1",
      captainId,
      role: "implement",
      rung: 1,
      presetName: "Captain Implement · 1",
      source: "dispatch",
      attachedAt: 2_000,
    });
  });

  test("dispatch --thread attaches an existing thread in Tasks and binds it", async () => {
    const { host, captainId, dispatchOne, expectAttached, expectBinding, task } =
      await issuesHost();
    host.addThread({ id: "thr_side", status: "idle" });
    expect(await dispatchOne("Review", ["--thread", "thr_side"])).toBe("thr_side");
    expectAttached("thr_side", "Review");
    expectBinding("thr_side", {
      taskId: task.id,
      captainId,
      role: "review",
      rung: null,
      presetName: "Review",
      source: "dispatch",
    });
  });

  test("verdict records the tuple in issue_verdicts, moves the task to in_review, and stays authoritative over Tasks fields", async () => {
    const { host, captainId, rpc, dispatchOne, expectStatusRow, verdictOk, task } =
      await issuesHost();
    await dispatchOne();
    host.setNow(3_000);
    await verdictOk("review", "passed", HEAD);
    host.setNow(4_000);
    await verdictOk("triage", "reproduced");

    const verdicts = () => host.server.store.verdictsOf([task.id]).get(task.id);
    const row = (field: string, value: string, head: string | null, at: number) => ({
      taskId: task.id,
      taskKey: "BBPLUGINS-1",
      field,
      value,
      head,
      writtenAt: iso(at),
    });
    expect(task.status).toBe("in_review");
    expect(verdicts()).toEqual([
      row("review", "passed", HEAD, 3_000),
      row("triage", "reproduced", null, 4_000),
    ]);
    await expectStatusRow({ state: "ready", head: HEAD });
    const listed = await rpc<{ tasks: { key: string; ready: boolean }[] }>("tasks", { captainId });
    expect(listed.tasks.map((t) => [t.key, t.ready])).toEqual([["BBPLUGINS-1", true]]);

    // A rerun with the same value and head keeps the first written time; a new head takes a new one.
    host.setNow(5_000);
    await verdictOk("review", "passed", HEAD);
    expect(verdicts()?.[0]?.writtenAt).toBe(iso(3_000));
    const next = "e".repeat(40);
    await verdictOk("review", "passed", next);
    expect(verdicts()?.[0]).toMatchObject({ head: next, writtenAt: iso(5_000) });
  });

  test("a --notify-parent report lands in crew_reports, follows its delivery state, and gets its first line on task show", async () => {
    const { host, as, dispatchOne, status, expectStatusRow, task } = await issuesHost();
    const threadId = await dispatchOne();
    host.updateThread(threadId, { status: "idle" });
    host.setNow(6_000);
    const comment = host.report("BBPLUGINS-1", threadId, "\nBlocked: need a token\n\nDetail.");

    expect((await status("--all")).rows.find((row) => row.thread === threadId)?.note).toMatch(
      /^reported /u,
    );
    expectOne(host.server.store.latestReports([threadId]), {
      threadId,
      taskId: task.id,
      commentId: comment.id,
      firstLine: null,
      notify: true,
      createdAt: 6_000,
      delivery: { state: "delivered" },
    });

    comment.delivery = { state: "undeliverable", reason: "parent archived" };
    await host.server.check.pass();
    expect((await as(["task", "show", "BBPLUGINS-1", "--json"])).exitCode).toBe(0);
    expectOne(host.server.store.latestReports([threadId]), {
      firstLine: "Blocked: need a token",
      delivery: { state: "undeliverable", reason: "parent archived" },
    });
    await expectStatusRow({
      state: "undeliverable",
      thread: threadId,
      note: expect.stringContaining("report undeliverable: parent archived"),
    });
  });

  test("a thread Tasks detaches stays bound but off the task", async () => {
    const { host, dispatchOne, status, expectBinding } = await issuesHost();
    const threadId = await dispatchOne();
    host.tasks.taskThreads = host.tasks.taskThreads.filter((row) => row.threadId !== threadId);
    expect((await status("--all")).rows.find((row) => row.thread === threadId)?.note).toContain(
      "on no task",
    );
    expectBinding(threadId, { liveStatus: DETACHED, role: "implement" });
  });
});

describe("issue table invariants: concurrency, adoption, unchanged reads, and changed-since", () => {
  test("a read captured before a re-bind does not revert it, and the re-bind resets live status and rung", async () => {
    const { host, dispatchOne, expectBinding, attachChild } = await issuesHost();
    attachChild("thr_side", "Captain Implement · 2");
    host.tasks.taskThreads[0]!.liveStatus = "completed";
    await host.server.issues.read(["thr_side"]);
    expectBinding("thr_side", { rung: 2 });

    const held = deferred();
    host.crewSnapshotHold.afterCapture = held.promise;
    const snapshots = () => host.tasks.calls.filter((c) => c.method === "crewSnapshot").length;
    const before = snapshots();
    const pending = host.server.issues.read(["thr_side"]);
    await vi.waitFor(() => expect(snapshots()).toBe(before + 1));
    host.crewSnapshotHold.afterCapture = null;
    expect(await dispatchOne("Review", ["--thread", "thr_side"])).toBe("thr_side");
    held.resolve();
    await pending;
    expectBinding("thr_side", {
      presetName: "Review",
      role: "review",
      rung: null,
      liveStatus: null,
    });
  });

  test("a child the check adopts as crew gets its Captain on the binding", async () => {
    const { host, captainId, expectBinding, attachChild, task } = await issuesHost();
    task.status = "in_progress";
    attachChild("thr_lost", "Review", 500);
    await host.server.check.pass();
    await host.server.issues.read(["thr_lost"]);
    expectBinding("thr_lost", { captainId, role: "review" });
  });

  test("the second read of an unchanged crew writes nothing and prepares a constant number of statements", async () => {
    const { host, attachChild } = await issuesHost();
    const ids = Array.from({ length: 12 }, (_, i) => {
      const task = host.addTask(`BBPLUGINS-${i + 2}`, { status: "todo" });
      const id = `thr_c${i + 2}`;
      attachChild(id, "Captain Implement · 1", undefined, task.id);
      host.report(task.key, id, "Final: done");
      return id;
    });
    await host.server.issues.read(ids);
    const db = host.bb.storage.database();
    const prepare = vi.spyOn(db, "prepare");
    const changes = () => (db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
    const before = changes();
    prepare.mockClear();
    await host.server.issues.read(ids);
    const prepared = prepare.mock.calls.length;
    prepare.mockRestore();
    expect(changes()).toBe(before);
    expect(prepared).toBeLessThanOrEqual(4);
  });

  test("a changed-since read includes tasks whose verdict changed after the cutoff even when Tasks reports unchanged", async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "captain" });
    onTestFinished(() => harness.lifecycle.dispose());
    const store = openStore(bb);
    const ref = { taskId: "task_1", taskKey: "BBP-1" };
    const shared = {
      threadId: "thr_crew",
      presetName: "Captain Implement · 1",
      liveStatus: "idle",
    };
    store.bindIssueThread({
      ...shared,
      ...ref,
      captainId: "thr_captain",
      role: "implement",
      rung: 1,
      source: "dispatch",
      attachedAt: 10,
      updatedAt: 10,
    });
    store.putVerdict(
      { ...ref, field: "review", value: "passed", head: HEAD, writtenAt: iso(30_000) },
      30_000,
    );
    const row = {
      ...shared,
      attachedAt: iso(10),
      updatedAt: iso(10),
      parentTask: null,
      fields: [],
      lastNotifyingComment: null,
      task: {
        id: "task_1",
        key: "BBP-1",
        title: "Ready",
        status: "in_review",
        updatedAt: iso(20_000),
      },
    };
    const crewSnapshot = vi.fn(async (_ids: readonly string[], changedSince?: string) =>
      changedSince === undefined ? [row] : [],
    );
    const issues = createIssues({ bb, store, tasks: { crewSnapshot }, now: () => 40_000 });
    expect((await issues.read(["thr_crew"], iso(25_000))).map((e) => e.task.key)).toEqual([
      "BBP-1",
    ]);
  });

  test("status --since shows a verdict recorded after the cursor", async () => {
    const { host, dispatchOne, status, expectStatusRow, verdictOk, task } = await issuesHost();
    host.setNow(20_000);
    task.status = "in_review";
    host.updateThread(await dispatchOne(), { status: "idle" });
    const { cursor } = await status();
    host.setNow(30_000);
    await verdictOk("review", "passed", HEAD);
    await expectStatusRow({ state: "ready", task: "BBPLUGINS-1" }, "--since", cursor);
  });
});
