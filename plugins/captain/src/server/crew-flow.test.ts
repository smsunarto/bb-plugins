import { describe, expect, test } from "vitest";
import { captainHost, newCaptain, type CaptainHost } from "../../test/test-host.ts";

type CliJson = {
  ok: boolean;
  results: Record<string, unknown>[];
  blockers?: { reason: string; fix: string }[];
};

type StatusJson = {
  ok: boolean;
  cursor: string;
  counts: Record<string, number>;
  rows: {
    id: string;
    state: string;
    thread: string | null;
    role: string | null;
    task: string | null;
    head: string | null;
    note: string;
  }[];
};

type OverviewTasksJson = {
  tasks: {
    key: string;
    title: string;
    status: string;
    ready: boolean;
    crew: { threadId: string; role: string | null; state: string } | null;
  }[];
  total: number;
};

const runAs = (host: CaptainHost, captainId: string) => (argv: string[]) =>
  host.harness.behavior.runCli(argv, { threadId: captainId });

const parseJson = <T>(stdout: string): T => JSON.parse(stdout) as T;

const HEAD_SHA = "a".repeat(40);

describe("crew flow end to end", () => {
  test("create -> dispatch Implement -> Final report -> dispatch Review -> passed verdict -> ready", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins"]);
    const as = runAs(host, captainId);

    // 1. Create a task owned by this Captain.
    const created = await as([
      "create",
      "--project",
      "BBPLUGINS",
      "--title",
      "Add tracker seam",
      "--description",
      "You are a crew thread for the Plugins Captain.\n\nRefactor behind a tracker backend.",
      "--status",
      "todo",
      "--json",
    ]);
    expect(created.exitCode).toBe(0);
    const createdBody = parseJson<CliJson>(created.stdout);
    expect(createdBody.ok).toBe(true);
    const taskKey = String(createdBody.results[0]?.["id"] ?? "");
    expect(taskKey).toMatch(/^BBPLUGINS-\d+$/u);
    expect(createdBody.results[0]).toMatchObject({
      id: taskKey,
      ok: true,
      state: "created",
      status: "todo",
    });

    const beforeDispatch = (await host.callRpc("tasks", { captainId })) as OverviewTasksJson;
    expect(beforeDispatch.tasks).toEqual([
      expect.objectContaining({
        key: taskKey,
        title: "Add tracker seam",
        status: "todo",
        ready: false,
        crew: null,
      }),
    ]);

    // 2. Dispatch Implement crew on the new task.
    host.setNow(10_000);
    const implDispatch = await as(["dispatch", taskKey, "--role", "Implement", "--json"]);
    expect(implDispatch.exitCode).toBe(0);
    const implBody = parseJson<CliJson>(implDispatch.stdout);
    expect(implBody.ok).toBe(true);
    const implThreadId = String(implBody.results[0]?.["thread"] ?? "");
    expect(implThreadId).toMatch(/^thr_/u);
    expect(implBody.results[0]).toMatchObject({
      id: taskKey,
      ok: true,
      role: "Implement",
      state: "started",
      thread: implThreadId,
    });

    const whileWorking = await as(["status", "--all", "--json"]);
    expect(whileWorking.exitCode).toBe(0);
    const whileWorkingBody = parseJson<StatusJson>(whileWorking.stdout);
    expect(whileWorkingBody.counts).toMatchObject({ working: 1, stalled: 0, ready: 0 });
    expect(whileWorkingBody.rows).toContainEqual(
      expect.objectContaining({
        id: taskKey,
        state: "working",
        thread: implThreadId,
        role: "Implement",
        task: taskKey,
      }),
    );

    const inProgressTasks = (await host.callRpc("tasks", { captainId })) as OverviewTasksJson;
    expect(inProgressTasks.tasks).toEqual([
      expect.objectContaining({
        key: taskKey,
        status: "in_progress",
        ready: false,
        crew: expect.objectContaining({ threadId: implThreadId, role: "Implement" }),
      }),
    ]);

    // 3. Record Implement's Final: report and confirm status shows it on the crew row.
    host.setNow(20_000);
    host.report(taskKey, implThreadId, `Final: implemented tracker seam\n\nHead: ${HEAD_SHA}`);
    host.updateThread(implThreadId, { status: "idle", updatedAt: 20_000 });

    host.setNow(25_000);
    const afterImplReport = await as(["status", "--all", "--json"]);
    expect(afterImplReport.exitCode).toBe(0);
    const afterImplBody = parseJson<StatusJson>(afterImplReport.stdout);
    expect(afterImplBody.counts).toMatchObject({ idle: 1, stalled: 0, ready: 0 });
    const implRow = afterImplBody.rows.find((row) => row.thread === implThreadId);
    expect(implRow).toMatchObject({
      id: taskKey,
      state: "idle",
      thread: implThreadId,
      role: "Implement",
      task: taskKey,
    });
    expect(implRow?.note).toMatch(/reported .+ ago/u);
    expect(implRow?.note).toContain("in_progress");

    // 4. Dispatch Review crew on the same task.
    host.setNow(30_000);
    const reviewDispatch = await as(["dispatch", taskKey, "--role", "Review", "--json"]);
    expect(reviewDispatch.exitCode).toBe(0);
    const reviewBody = parseJson<CliJson>(reviewDispatch.stdout);
    expect(reviewBody.ok).toBe(true);
    const reviewThreadId = String(reviewBody.results[0]?.["thread"] ?? "");
    expect(reviewThreadId).toMatch(/^thr_/u);
    expect(reviewThreadId).not.toBe(implThreadId);
    expect(reviewBody.results[0]).toMatchObject({
      id: taskKey,
      ok: true,
      role: "Review",
      state: "started",
      thread: reviewThreadId,
    });
    expect(typeof reviewBody.results[0]?.["baseBranch"]).toBe("string");

    const duringReview = await as(["status", "--all", "--json"]);
    expect(duringReview.exitCode).toBe(0);
    const duringReviewBody = parseJson<StatusJson>(duringReview.stdout);
    expect(duringReviewBody.rows).toContainEqual(
      expect.objectContaining({
        id: taskKey,
        state: "working",
        thread: reviewThreadId,
        role: "Review",
        task: taskKey,
      }),
    );

    // 5. Record Review's Final: report and pass the review verdict; task becomes ready.
    host.setNow(40_000);
    host.report(taskKey, reviewThreadId, `Final: review passed at ${HEAD_SHA}`);
    host.updateThread(reviewThreadId, { status: "idle", updatedAt: 40_000 });

    host.setNow(45_000);
    const verdict = await as([
      "verdict",
      taskKey,
      "review",
      "passed",
      "--head",
      HEAD_SHA,
      "--reason",
      "All checks passed",
      "--json",
    ]);
    expect(verdict.exitCode).toBe(0);
    const verdictBody = parseJson<CliJson>(verdict.stdout);
    expect(verdictBody.ok).toBe(true);
    expect(verdictBody.results[0]).toMatchObject({
      id: taskKey,
      ok: true,
      state: "recorded",
      field: "review",
      value: "passed",
      head: HEAD_SHA,
    });

    const readyStatus = await as(["status", "--json"]);
    expect(readyStatus.exitCode).toBe(0);
    const readyStatusBody = parseJson<StatusJson>(readyStatus.stdout);
    expect(readyStatusBody.counts).toMatchObject({ ready: 1, stalled: 0 });
    const readyRow = readyStatusBody.rows.find(
      (row) => row.state === "ready" && row.task === taskKey,
    );
    expect(readyRow).toMatchObject({
      id: taskKey,
      state: "ready",
      thread: null,
      task: taskKey,
      head: HEAD_SHA,
    });
    expect(readyRow?.note).toContain(`review passed @${HEAD_SHA}`);
    expect(readyRow?.note).toContain("in_review");

    const readyTasks = (await host.callRpc("tasks", { captainId })) as OverviewTasksJson;
    expect(readyTasks.tasks).toEqual([
      expect.objectContaining({
        key: taskKey,
        status: "in_review",
        ready: true,
      }),
    ]);
  });

  test("the same flow with bb captain report in place of bb tasks comment --notify-parent", async () => {
    const host = await captainHost();
    const captainId = await newCaptain(host, ["--name", "Plugins", "--repo", "bb-plugins"]);
    const as = runAs(host, captainId);
    const crewRun = (threadId: string) => (argv: string[]) =>
      host.harness.behavior.runCli(argv, { threadId });

    const created = await as([
      "create",
      "--project",
      "BBPLUGINS",
      "--title",
      "Add tracker seam",
      "--description",
      "You are a crew thread for the Plugins Captain.\n\nRefactor behind a tracker backend.",
      "--status",
      "todo",
      "--json",
    ]);
    expect(created.exitCode).toBe(0);
    const taskKey = String(parseJson<CliJson>(created.stdout).results[0]?.["id"] ?? "");
    expect(taskKey).toMatch(/^BBPLUGINS-\d+$/u);

    host.setNow(10_000);
    const implDispatch = await as(["dispatch", taskKey, "--role", "Implement", "--json"]);
    expect(implDispatch.exitCode).toBe(0);
    const implThreadId = String(parseJson<CliJson>(implDispatch.stdout).results[0]?.["thread"]);
    expect(implThreadId).toMatch(/^thr_/u);

    // Implement reports through Captain, which wakes its Captain itself.
    host.setNow(20_000);
    host.sent.length = 0;
    const implReport = await crewRun(implThreadId)([
      "report",
      taskKey,
      "--body",
      `Final: implemented tracker seam\n\nHead: ${HEAD_SHA}`,
      "--json",
    ]);
    expect(implReport.exitCode, implReport.stderr).toBe(0);
    expect(parseJson<CliJson>(implReport.stdout).results[0]).toMatchObject({
      id: taskKey,
      ok: true,
      state: "reported",
      delivery: { state: "delivered" },
    });
    expect(host.sent.filter((message) => message.threadId === captainId)).toEqual([
      expect.objectContaining({
        text: expect.stringMatching(
          new RegExp(
            `^\\[tasks\\] ${taskKey} Final: implemented tracker seam · ${implThreadId}`,
            "u",
          ),
        ),
        senderThreadId: implThreadId,
      }),
    ]);
    host.updateThread(implThreadId, { status: "idle", updatedAt: 20_000 });

    host.setNow(25_000);
    const afterImplReport = await as(["status", "--all", "--json"]);
    const afterImplBody = parseJson<StatusJson>(afterImplReport.stdout);
    expect(afterImplBody.counts).toMatchObject({ idle: 1, stalled: 0, ready: 0 });
    const implRow = afterImplBody.rows.find((row) => row.thread === implThreadId);
    expect(implRow).toMatchObject({ id: taskKey, state: "idle", role: "Implement", task: taskKey });
    expect(implRow?.note).toMatch(/reported .+ ago/u);
    expect(implRow?.note).toContain("in_progress");

    host.setNow(30_000);
    const reviewDispatch = await as(["dispatch", taskKey, "--role", "Review", "--json"]);
    expect(reviewDispatch.exitCode).toBe(0);
    const reviewThreadId = String(parseJson<CliJson>(reviewDispatch.stdout).results[0]?.["thread"]);
    expect(reviewThreadId).not.toBe(implThreadId);

    host.setNow(40_000);
    const reviewReport = await crewRun(reviewThreadId)([
      "report",
      taskKey,
      "--body",
      `Final: review passed at ${HEAD_SHA}`,
    ]);
    expect(reviewReport.exitCode, reviewReport.stderr).toBe(0);
    host.updateThread(reviewThreadId, { status: "idle", updatedAt: 40_000 });

    host.setNow(45_000);
    const verdict = await as([
      "verdict",
      taskKey,
      "review",
      "passed",
      "--head",
      HEAD_SHA,
      "--reason",
      "All checks passed",
      "--json",
    ]);
    expect(verdict.exitCode).toBe(0);

    const readyStatusBody = parseJson<StatusJson>((await as(["status", "--json"])).stdout);
    expect(readyStatusBody.counts).toMatchObject({ ready: 1, stalled: 0 });
    expect(
      readyStatusBody.rows.find((row) => row.state === "ready" && row.task === taskKey),
    ).toMatchObject({ id: taskKey, state: "ready", thread: null, head: HEAD_SHA });

    const shown = await as(["task", "show", taskKey, "--json"]);
    expect(shown.exitCode).toBe(0);
    const reports = (JSON.parse(shown.stdout) as { reports: Record<string, unknown>[] }).reports;
    expect(
      reports.map((report) => [report["threadId"], report["firstLine"], report["notify"]]),
    ).toEqual([
      [implThreadId, "Final: implemented tracker seam", true],
      [reviewThreadId, `Final: review passed at ${HEAD_SHA}`, true],
    ]);

    const readyTasks = (await host.callRpc("tasks", { captainId })) as OverviewTasksJson;
    expect(readyTasks.tasks).toEqual([
      expect.objectContaining({ key: taskKey, status: "in_review", ready: true }),
    ]);
  });
});
