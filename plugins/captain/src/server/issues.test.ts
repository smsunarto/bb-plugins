import { describe, expect, test } from "vitest";
import { DETACHED } from "./issues.ts";
import { captainHost, newCaptain } from "../../test/test-host.ts";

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

type StatusJson = { rows: { id: string; state: string; thread: string | null; note: string }[] };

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

  test("verdict records the tuple in issue_verdicts, copies it to the Tasks field, and moves the task to in_review", async () => {
    const { host, as, task } = await issuesHost();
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
    expect(task.fields.get("review")).toMatchObject({ value: "passed", head: HEAD });
    expect(task.fields.get("triage")).toMatchObject({ value: "reproduced", head: null });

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
    expect(task.fields.get("review")).toMatchObject({ head: next });
  });

  test("a --notify-parent report lands in crew_reports, follows its delivery state, and gets its first line", async () => {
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
