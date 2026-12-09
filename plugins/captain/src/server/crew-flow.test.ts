import { describe, expect, test } from "vitest";
import { captainSession, parseCliJson, type CliJson } from "../../test/test-host.ts";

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

const HEAD_SHA = "a".repeat(40);

describe("crew flow end to end", () => {
  test.each(["tasks-comment", "captain-report"] as const)(
    "create -> dispatch Implement -> Final report -> dispatch Review -> passed verdict -> ready (%s)",
    async (reportVia) => {
      const { host, captainId, run, as, rpc } = await captainSession({
        captainArgs: ["--name", "Plugins", "--repo", "bb-plugins"],
      });

      const sendReport = async (taskKey: string, threadId: string, body: string) => {
        if (reportVia === "tasks-comment") {
          host.report(taskKey, threadId, body);
          return;
        }
        host.sent.length = 0;
        const res = await run(["report", taskKey, "--body", body, "--json"], threadId);
        expect(res.exitCode, res.stderr).toBe(0);
        expect(parseCliJson<CliJson>(res.stdout).results[0]).toMatchObject({
          id: taskKey,
          ok: true,
          state: "reported",
          delivery: { state: "delivered" },
        });
        expect(host.sent.filter((message) => message.threadId === captainId)).toEqual([
          expect.objectContaining({
            text: expect.stringMatching(
              new RegExp(`^\\[tasks\\] ${taskKey} ${body.split("\n")[0]} · ${threadId}`, "u"),
            ),
            senderThreadId: threadId,
          }),
        ]);
      };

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
      const createdBody = parseCliJson<CliJson>(created.stdout);
      expect(createdBody.ok).toBe(true);
      const taskKey = String(createdBody.results[0]?.["id"] ?? "");
      expect(taskKey).toMatch(/^BBPLUGINS-\d+$/u);
      expect(createdBody.results[0]).toMatchObject({
        id: taskKey,
        ok: true,
        state: "created",
        status: "todo",
      });

      expect((await rpc<OverviewTasksJson>("tasks", { captainId })).tasks).toEqual([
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
      const implBody = parseCliJson<CliJson>(implDispatch.stdout);
      const implThreadId = String(implBody.results[0]?.["thread"] ?? "");
      expect(implThreadId).toMatch(/^thr_/u);
      expect(implBody.results[0]).toMatchObject({
        id: taskKey,
        ok: true,
        role: "Implement",
        state: "started",
        thread: implThreadId,
      });

      const whileWorkingBody = parseCliJson<StatusJson>(
        (await as(["status", "--all", "--json"])).stdout,
      );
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
      expect((await rpc<OverviewTasksJson>("tasks", { captainId })).tasks).toEqual([
        expect.objectContaining({
          key: taskKey,
          status: "in_progress",
          ready: false,
          crew: expect.objectContaining({ threadId: implThreadId, role: "Implement" }),
        }),
      ]);

      // 3. Record Implement's Final: report and confirm status shows it on the crew row.
      host.setNow(20_000);
      await sendReport(
        taskKey,
        implThreadId,
        `Final: implemented tracker seam\n\nHead: ${HEAD_SHA}`,
      );
      host.updateThread(implThreadId, { status: "idle", updatedAt: 20_000 });

      host.setNow(25_000);
      const afterImplBody = parseCliJson<StatusJson>(
        (await as(["status", "--all", "--json"])).stdout,
      );
      expect(afterImplBody.counts).toMatchObject({ idle: 1, stalled: 0, ready: 0 });
      const implRow = afterImplBody.rows.find((row) => row.thread === implThreadId);
      expect(implRow).toMatchObject({
        id: taskKey,
        state: "idle",
        role: "Implement",
        task: taskKey,
      });
      expect(implRow?.note).toMatch(/reported .+ ago/u);
      expect(implRow?.note).toContain("in_progress");

      // 4. Dispatch Review crew on the same task.
      host.setNow(30_000);
      const reviewDispatch = await as(["dispatch", taskKey, "--role", "Review", "--json"]);
      expect(reviewDispatch.exitCode).toBe(0);
      const reviewBody = parseCliJson<CliJson>(reviewDispatch.stdout);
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

      const duringReviewBody = parseCliJson<StatusJson>(
        (await as(["status", "--all", "--json"])).stdout,
      );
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
      await sendReport(taskKey, reviewThreadId, `Final: review passed at ${HEAD_SHA}`);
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
      expect(parseCliJson<CliJson>(verdict.stdout).results[0]).toMatchObject({
        id: taskKey,
        ok: true,
        state: "recorded",
        field: "review",
        value: "passed",
        head: HEAD_SHA,
      });

      const readyStatusBody = parseCliJson<StatusJson>((await as(["status", "--json"])).stdout);
      expect(readyStatusBody.counts).toMatchObject({ ready: 1, stalled: 0 });
      const readyRow = readyStatusBody.rows.find(
        (row) => row.state === "ready" && row.task === taskKey,
      );
      expect(readyRow).toMatchObject({ id: taskKey, state: "ready", thread: null, head: HEAD_SHA });
      expect(readyRow?.note).toContain(`review passed @${HEAD_SHA}`);
      expect(readyRow?.note).toContain("in_review");

      if (reportVia === "captain-report") {
        const shown = await as(["task", "show", taskKey, "--json"]);
        expect(shown.exitCode).toBe(0);
        const reports = (JSON.parse(shown.stdout) as { reports: Record<string, unknown>[] })
          .reports;
        expect(
          reports.map((report) => [report["threadId"], report["firstLine"], report["notify"]]),
        ).toEqual([
          [implThreadId, "Final: implemented tracker seam", true],
          [reviewThreadId, `Final: review passed at ${HEAD_SHA}`, true],
        ]);
      }

      expect((await rpc<OverviewTasksJson>("tasks", { captainId })).tasks).toEqual([
        expect.objectContaining({ key: taskKey, status: "in_review", ready: true }),
      ]);
    },
  );
});
