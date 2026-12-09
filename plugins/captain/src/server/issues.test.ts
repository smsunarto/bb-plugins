import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { createIssues, DETACHED } from "./issues.ts";
import { openStore } from "./store.ts";
import { captainHost, newCaptain, type CaptainHost } from "../../test/test-host.ts";

const HEAD = "c".repeat(40);

async function issuesHost() {
  const host = await captainHost();
  host.setNow(1_000);
  const captainId = await newCaptain(host);
  const as = (argv: string[]) => host.runCli(argv, { threadId: captainId });
  const task = host.addTask("BBPLUGINS-1", { title: "Bind me", status: "todo" });
  return { host, captainId, as, task };
}

async function dispatch(as: (argv: string[]) => Promise<{ stdout: string }>, role = "Implement") {
  const result = await as(["dispatch", "BBPLUGINS-1", "--role", role, "--json"]);
  return String(
    (JSON.parse(result.stdout) as { results: { thread: string }[] }).results[0]?.thread,
  );
}

type StatusJson = {
  rows: { id: string; state: string; thread: string | null; head?: string | null; note: string }[];
};
type Listing = { tasks: { key: string; ready: boolean }[] };

const readyOf = async (host: CaptainHost, captainId: string) =>
  Object.fromEntries(
    ((await host.callRpc("tasks", { captainId })) as Listing).tasks.map((task) => [
      task.key,
      task.ready,
    ]),
  );

describe("writes keep Tasks in step and fill Captain's tables", () => {
  test("dispatch attaches the thread in Tasks and binds it in issue_threads with role and rung", async () => {
    const { host, captainId, as, task } = await issuesHost();
    host.setNow(2_000);
    const threadId = await dispatch(as);

    expect(host.tasks.taskThreads).toContainEqual(
      expect.objectContaining({ taskId: task.id, threadId, presetName: "Captain Implement · 1" }),
    );
    expect(host.server.store.issueThreadsOf([threadId])).toEqual([
      expect.objectContaining({
        threadId,
        taskId: task.id,
        taskKey: "BBPLUGINS-1",
        captainId,
        role: "implement",
        rung: 1,
        presetName: "Captain Implement · 1",
        source: "dispatch",
        attachedAt: 2_000,
      }),
    ]);
  });

  test("dispatch --thread attaches an existing thread in Tasks and binds it", async () => {
    const { host, captainId, as, task } = await issuesHost();
    host.addThread({ id: "thr_side", status: "idle" });
    const result = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Review",
      "--thread",
      "thr_side",
      "--json",
    ]);
    expect(result.exitCode, result.stdout).toBe(0);

    expect(host.tasks.taskThreads).toContainEqual(
      expect.objectContaining({ taskId: task.id, threadId: "thr_side", presetName: "Review" }),
    );
    expect(host.server.store.issueThreadsOf(["thr_side"])).toEqual([
      expect.objectContaining({
        taskId: task.id,
        captainId,
        role: "review",
        rung: null,
        presetName: "Review",
        source: "dispatch",
      }),
    ]);
  });

  test("verdict records the tuple in issue_verdicts, moves the task to in_review, and stays authoritative over Tasks fields", async () => {
    const { host, captainId, as, task } = await issuesHost();
    await dispatch(as);
    host.setNow(3_000);
    const review = await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", HEAD]);
    expect(review.exitCode, review.stdout).toBe(0);
    host.setNow(4_000);
    const triage = await as(["verdict", "BBPLUGINS-1", "triage", "reproduced"]);
    expect(triage.exitCode, triage.stdout).toBe(0);

    expect(task.status).toBe("in_review");
    const written = (at: number) => new Date(at).toISOString();
    expect(host.server.store.verdictsOf([task.id]).get(task.id)).toEqual([
      {
        taskId: task.id,
        taskKey: "BBPLUGINS-1",
        field: "review",
        value: "passed",
        head: HEAD,
        writtenAt: written(3_000),
      },
      {
        taskId: task.id,
        taskKey: "BBPLUGINS-1",
        field: "triage",
        value: "reproduced",
        head: null,
        writtenAt: written(4_000),
      },
    ]);

    // Tasks' own fields never override Captain's store.
    task.fields.set("review", {
      value: "findings",
      head: null,
      writtenAt: new Date(9_000).toISOString(),
    });
    const status = JSON.parse((await as(["status", "--json"])).stdout) as StatusJson;
    expect(status.rows).toContainEqual(expect.objectContaining({ state: "ready", head: HEAD }));
    expect(await readyOf(host, captainId)).toEqual({ "BBPLUGINS-1": true });

    // A rerun with the same value and head keeps the first written time; a new head takes a new one.
    host.setNow(5_000);
    await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", HEAD]);
    expect(host.server.store.verdictsOf([task.id]).get(task.id)?.[0]?.writtenAt).toBe(
      written(3_000),
    );
    const next = "e".repeat(40);
    await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", next]);
    expect(host.server.store.verdictsOf([task.id]).get(task.id)?.[0]).toMatchObject({
      head: next,
      writtenAt: written(5_000),
    });
  });

  test("a --notify-parent report lands in crew_reports, follows its delivery state, and gets its first line on task show", async () => {
    const { host, captainId, as, task } = await issuesHost();
    const threadId = await dispatch(as);
    host.updateThread(threadId, { status: "idle" });
    host.setNow(6_000);
    const comment = host.report("BBPLUGINS-1", threadId, "\nBlocked: need a token\n\nDetail.");

    const status = JSON.parse((await as(["status", "--all", "--json"])).stdout) as StatusJson;
    expect(status.rows.find((row) => row.thread === threadId)?.note).toMatch(/^reported /u);
    expect(host.server.store.latestReports([threadId])).toEqual([
      expect.objectContaining({
        threadId,
        taskId: task.id,
        commentId: comment.id,
        firstLine: null,
        notify: true,
        createdAt: 6_000,
        delivery: { state: "delivered" },
      }),
    ]);

    comment.delivery = { state: "undeliverable", reason: "parent archived" };
    await host.server.check.pass();
    expect((await as(["task", "show", "BBPLUGINS-1", "--json"])).exitCode).toBe(0);
    expect(host.server.store.latestReports([threadId])).toEqual([
      expect.objectContaining({
        firstLine: "Blocked: need a token",
        delivery: { state: "undeliverable", reason: "parent archived" },
      }),
    ]);
    const after = JSON.parse(
      (await host.runCli(["status", "--json"], { threadId: captainId })).stdout,
    ) as StatusJson;
    expect(after.rows).toContainEqual(
      expect.objectContaining({
        state: "undeliverable",
        thread: threadId,
        note: expect.stringContaining("report undeliverable: parent archived"),
      }),
    );
  });

  test("a thread Tasks detaches stays bound but off the task", async () => {
    const { host, as } = await issuesHost();
    const threadId = await dispatch(as);
    host.tasks.taskThreads = host.tasks.taskThreads.filter((row) => row.threadId !== threadId);

    const status = JSON.parse((await as(["status", "--all", "--json"])).stdout) as StatusJson;
    expect(status.rows.find((row) => row.thread === threadId)?.note).toContain("on no task");
    expect(host.server.store.issueThreadsOf([threadId])).toEqual([
      expect.objectContaining({ liveStatus: DETACHED, role: "implement" }),
    ]);
  });
});

describe("issue table invariants: concurrency, adoption, unchanged reads, and changed-since", () => {
  test("a read captured before a re-bind does not revert it, and the re-bind resets live status and rung", async () => {
    const { host, captainId, as, task } = await issuesHost();
    host.addThread({ id: "thr_side", status: "idle", parentThreadId: captainId });
    host.attach(task.id, "thr_side", "Captain Implement · 2");
    host.tasks.taskThreads[0]!.liveStatus = "completed";
    await host.server.issues.read(["thr_side"]);
    expect(host.server.store.issueThreadsOf(["thr_side"])[0]).toMatchObject({ rung: 2 });

    let release = () => {};
    host.crewSnapshotHold.afterCapture = new Promise<void>((resolve) => {
      release = resolve;
    });
    const snapshots = () =>
      host.tasks.calls.filter((call) => call.method === "crewSnapshot").length;
    const before = snapshots();
    const pending = host.server.issues.read(["thr_side"]);
    await vi.waitFor(() => expect(snapshots()).toBe(before + 1));
    host.crewSnapshotHold.afterCapture = null;
    const adopt = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Review",
      "--thread",
      "thr_side",
      "--json",
    ]);
    release();
    await pending;
    expect(adopt.exitCode, adopt.stdout).toBe(0);
    expect(host.server.store.issueThreadsOf(["thr_side"])).toEqual([
      expect.objectContaining({
        presetName: "Review",
        role: "review",
        rung: null,
        liveStatus: null,
      }),
    ]);
  });

  test("a child the check adopts as crew gets its Captain on the binding", async () => {
    const { host, captainId, task } = await issuesHost();
    task.status = "in_progress";
    host.addThread({ id: "thr_lost", parentThreadId: captainId, status: "idle", createdAt: 500 });
    host.attach(task.id, "thr_lost", "Review");
    await host.server.check.pass();
    await host.server.issues.read(["thr_lost"]);
    expect(host.server.store.issueThreadsOf(["thr_lost"])).toEqual([
      expect.objectContaining({ captainId, role: "review" }),
    ]);
  });

  test("the second read of an unchanged crew writes nothing and prepares a constant number of statements", async () => {
    const { host, captainId } = await issuesHost();
    const ids: string[] = [];
    for (let index = 2; index <= 13; index += 1) {
      const task = host.addTask(`BBPLUGINS-${index}`, { status: "todo" });
      const id = `thr_c${index}`;
      host.addThread({ id, parentThreadId: captainId, status: "idle" });
      host.attach(task.id, id, "Captain Implement · 1");
      host.report(task.key, id, "Final: done");
      ids.push(id);
    }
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
    store.bindIssueThread({
      threadId: "thr_crew",
      taskId: "task_1",
      taskKey: "BBP-1",
      captainId: "thr_captain",
      role: "implement",
      rung: 1,
      presetName: "Captain Implement · 1",
      liveStatus: "idle",
      source: "dispatch",
      attachedAt: 10,
      updatedAt: 10,
    });
    store.putVerdict(
      {
        taskId: "task_1",
        taskKey: "BBP-1",
        field: "review",
        value: "passed",
        head: HEAD,
        writtenAt: new Date(30_000).toISOString(),
      },
      30_000,
    );
    const row = {
      threadId: "thr_crew",
      presetName: "Captain Implement · 1",
      liveStatus: "idle",
      attachedAt: new Date(10).toISOString(),
      updatedAt: new Date(10).toISOString(),
      task: {
        id: "task_1",
        key: "BBP-1",
        title: "Ready",
        status: "in_review",
        updatedAt: new Date(20_000).toISOString(),
      },
      parentTask: null,
      fields: [],
      lastNotifyingComment: null,
    };
    const crewSnapshot = vi.fn(async (_ids: readonly string[], changedSince?: string) =>
      changedSince === undefined ? [row] : [],
    );
    const issues = createIssues({ bb, store, tasks: { crewSnapshot }, now: () => 40_000 });
    const rows = await issues.read(["thr_crew"], new Date(25_000).toISOString());
    expect(rows.map((entry) => entry.task.key)).toEqual(["BBP-1"]);
  });

  test("status --since shows a verdict recorded after the cursor", async () => {
    const { host, as, task } = await issuesHost();
    host.setNow(20_000);
    task.status = "in_review";
    const threadId = await dispatch(as);
    host.updateThread(threadId, { status: "idle" });
    const { cursor } = JSON.parse((await as(["status", "--json"])).stdout) as { cursor: string };
    host.setNow(30_000);
    expect(
      (await as(["verdict", "BBPLUGINS-1", "review", "passed", "--head", HEAD])).exitCode,
    ).toBe(0);
    const since = JSON.parse((await as(["status", "--since", cursor, "--json"])).stdout) as {
      rows: { state: string; task: string | null }[];
    };
    expect(since.rows).toContainEqual(
      expect.objectContaining({ state: "ready", task: "BBPLUGINS-1" }),
    );
  });
});
