import { expect, test } from "vitest";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { formatActiveTaskState } from "./task-status.tsx";

const NOW = Date.now();

function task(overrides: Partial<CaptainTaskItem>): CaptainTaskItem {
  return {
    key: "BBP-1",
    title: "A task",
    status: "in_progress",
    ready: false,
    crew: null,
    updatedAt: NOW,
    ...overrides,
  };
}

function crew(
  role: string | null,
  state: NonNullable<CaptainTaskItem["crew"]>["state"],
  extra = {},
) {
  return { threadId: "thr_crew", role, state, ...extra };
}

test("every banner status has a short label of at most 13 characters and keeps its full wording and tone", () => {
  const cases: Array<[CaptainTaskItem, string, string, string]> = [
    [task({ ready: true, status: "in_review" }), "Ready", "Waiting on ship", "success"],
    [
      task({ ready: true, crew: crew("Implement", "idle", { since: NOW, reportedAt: NOW }) }),
      "Ready",
      "Waiting on ship",
      "success",
    ],
    [
      task({ crew: crew("Implement", "needs-input") }),
      "Needs you",
      "Implement needs input",
      "warning",
    ],
    [task({ crew: crew("Review", "errored") }), "Errored", "Review errored", "destructive"],
    [task({ crew: crew("Implement", "working") }), "Working", "Implement working", "active"],
    [task({ crew: crew(null, "working") }), "Working", "Crew working", "active"],
    [task({ crew: crew("Review", "working") }), "Reviewing", "Review running", "active"],
    [
      task({ crew: crew("Implement", "idle", { since: NOW - 10, reportedAt: NOW }) }),
      "Needs Captain",
      "Implement waiting on Captain",
      "active",
    ],
    [task({ crew: crew("Implement", "idle") }), "Idle", "Implement idle", "muted"],
    [task({ status: "in_review" }), "In review", "In review", "muted"],
    [task({}), "In progress", "In progress", "muted"],
  ];
  for (const [input, label, full, tone] of cases) {
    expect(formatActiveTaskState(input)).toEqual({ label, full, tone });
    expect(label.length).toBeLessThanOrEqual(13);
  }
});
