import { describe, expect, test } from "vitest";
import { captainSession, writeDrive, makeShipProvider } from "../../test/test-host.ts";

type StatusJson = { counts: Record<string, number>; rows: Record<string, unknown>[] };
type OverviewJson = { tasks: Record<string, unknown>[] };

const HEAD_SHA = "a".repeat(40);
const BRIEF =
  "You are a crew thread for the Plugins Captain.\n\nRefactor behind a tracker backend.";

describe("crew flow end to end", () => {
  test.each(["tasks-comment", "captain-report"] as const)(
    "create -> dispatch Implement -> Final report -> dispatch Review -> passed verdict -> ready (%s)",
    async (reportVia) => {
      const { host, captainId, asJson, rpc } = await captainSession({
        shipData: makeShipProvider({
          readBranchHead: async (_, b) => (b === "main" ? "b".repeat(40) : HEAD_SHA),
          findPullRequestForHead: async () => ({
            number: 1,
            title: "review",
            url: "https://github.com/org/a/pull/1",
            state: "draft",
            headSha: HEAD_SHA,
            baseBranch: "main",
          }),
        }),
      });
      writeDrive(host, captainId, "repos/BBPLUGINS.md", "Repo: org/a");
      const status = async (...extra: string[]) =>
        (await asJson<StatusJson>(["status", ...extra])).json;
      const expectOverview = async (match: Record<string, unknown>) =>
        expect((await rpc<OverviewJson>("tasks", { captainId })).tasks).toEqual([
          expect.objectContaining(match),
        ]);

      const finish = async (taskKey: string, threadId: string, at: number, body: string) => {
        host.setNow(at);
        if (reportVia === "tasks-comment" && body.includes("implemented"))
          host.report(taskKey, threadId, body);
        else {
          host.sent.length = 0;
          const { result, json } = await asJson(["report", taskKey, "--body", body], threadId);
          expect(result.exitCode, result.stderr).toBe(0);
          expect(json.results[0]).toMatchObject({
            id: taskKey,
            ok: true,
            state: "reported",
            delivery: { state: "delivered" },
          });
          expect(host.sent.filter((m) => m.threadId === captainId)).toEqual([
            expect.objectContaining({
              text: expect.stringMatching(
                new RegExp(`^\\[tasks\\] ${taskKey} ${body.split("\n")[0]} · ${threadId}`, "u"),
              ),
              senderThreadId: threadId,
            }),
          ]);
        }
        host.updateThread(threadId, { status: "idle", updatedAt: at });
      };

      const dispatchRole = async (taskKey: string, role: string, at: number) => {
        host.setNow(at);
        const { result, json } = await asJson(["dispatch", taskKey, "--role", role]);
        expect(result.exitCode).toBe(0);
        const row = json.results[0];
        const threadId = String(row?.["thread"] ?? "");
        expect(threadId).toMatch(/^thr_/u);
        expect(row).toMatchObject({
          id: taskKey,
          ok: true,
          role,
          state: "started",
          thread: threadId,
        });
        const working = await status("--all");
        expect(working.rows).toContainEqual(
          expect.objectContaining({
            id: taskKey,
            state: "working",
            thread: threadId,
            role,
            task: taskKey,
          }),
        );
        return { threadId, row, working };
      };

      // 1. Create a task owned by this Captain.
      const created = await asJson([
        "create",
        "--project",
        "BBPLUGINS",
        "--title",
        "Add tracker seam",
        "--description",
        BRIEF,
        "--status",
        "todo",
      ]);
      expect(created.result.exitCode).toBe(0);
      expect(created.json.ok).toBe(true);
      const taskKey = String(created.json.results[0]?.["id"] ?? "");
      expect(taskKey).toMatch(/^BBPLUGINS-\d+$/u);
      expect(created.json.results[0]).toMatchObject({
        id: taskKey,
        ok: true,
        state: "created",
        status: "todo",
      });
      await expectOverview({
        key: taskKey,
        title: "Add tracker seam",
        status: "todo",
        ready: false,
        crew: null,
      });

      // 2. Dispatch Implement crew on the new task.
      const { threadId: implThreadId, working } = await dispatchRole(taskKey, "Implement", 10_000);
      expect(working.counts).toMatchObject({ working: 1, stalled: 0, ready: 0 });
      await expectOverview({
        key: taskKey,
        status: "in_progress",
        ready: false,
        crew: expect.objectContaining({ threadId: implThreadId, role: "Implement" }),
      });

      // 3. Record Implement's Final: report and confirm status shows it on the crew row.
      await finish(
        taskKey,
        implThreadId,
        20_000,
        `Final: implemented tracker seam\n\nHead: ${HEAD_SHA}`,
      );
      host.setNow(25_000);
      const afterImpl = await status("--all");
      expect(afterImpl.counts).toMatchObject({ idle: 1, stalled: 0, ready: 0 });
      const implRow = afterImpl.rows.find((row) => row["thread"] === implThreadId);
      expect(implRow).toMatchObject({
        id: taskKey,
        state: "idle",
        role: "Implement",
        task: taskKey,
      });
      expect(String(implRow?.["note"])).toMatch(/reported .+ ago/u);
      expect(String(implRow?.["note"])).toContain("in_progress");

      // 4. Dispatch Review crew on the same task.
      const { threadId: reviewThreadId, row: reviewRow } = await dispatchRole(
        taskKey,
        "Review",
        30_000,
      );
      expect(reviewThreadId).not.toBe(implThreadId);
      expect(typeof reviewRow?.["baseBranch"]).toBe("string");

      // 5. Record Review's Final: report and pass the review verdict; task becomes ready.
      await finish(taskKey, reviewThreadId, 40_000, `Final: 0 findings at ${HEAD_SHA}`);
      host.setNow(45_000);
      const token = host.server.store.latestReviewReport(
        captainId,
        host.tasks.tasks[0]!.id,
        reviewThreadId,
      )!.token!;
      expect(
        (
          await asJson([
            "round",
            "update",
            taskKey,
            "--head",
            HEAD_SHA,
            "--data",
            JSON.stringify({ checkEvidence: ["tests passed"] }),
          ])
        ).result.exitCode,
      ).toBe(0);
      const verdict = await asJson([
        "verdict",
        taskKey,
        "review",
        "passed",
        "--head",
        HEAD_SHA,
        "--report",
        token,
        "--reason",
        "All checks passed",
      ]);
      expect(verdict.result.exitCode).toBe(0);
      expect(verdict.json.results[0]).toMatchObject({
        id: taskKey,
        ok: true,
        state: "recorded",
        field: "review",
        value: "passed",
        head: HEAD_SHA,
      });

      const readyStatus = await status();
      expect(readyStatus.counts).toMatchObject({ ready: 1, stalled: 0 });
      const readyRow = readyStatus.rows.find(
        (r) => r["state"] === "ready" && r["task"] === taskKey,
      );
      expect(readyRow).toMatchObject({ id: taskKey, state: "ready", thread: null, head: HEAD_SHA });
      expect(String(readyRow?.["note"])).toContain(`review passed @${HEAD_SHA}`);
      expect(String(readyRow?.["note"])).toContain("in_review");

      if (reportVia === "captain-report") {
        const shown = await asJson<{ reports: Record<string, unknown>[] }>([
          "task",
          "show",
          taskKey,
        ]);
        expect(shown.result.exitCode).toBe(0);
        expect(shown.json.reports.map((r) => [r["threadId"], r["firstLine"], r["notify"]])).toEqual(
          [
            [implThreadId, "Final: implemented tracker seam", true],
            [reviewThreadId, `Final: 0 findings at ${HEAD_SHA}`, true],
          ],
        );
      }

      await expectOverview({ key: taskKey, status: "in_review", ready: true });
    },
  );
});
