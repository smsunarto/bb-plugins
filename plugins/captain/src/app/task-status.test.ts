import { expect, test } from "vitest";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { formatActiveTaskState } from "./task-status.tsx";
import { makeCrew, makeTaskItem } from "../../test/app-fixtures.ts";

const NOW = Date.now();
const task = (overrides: Partial<CaptainTaskItem> = {}): CaptainTaskItem =>
  makeTaskItem({ key: "BBP-1", title: "A task", crew: null, updatedAt: NOW, ...overrides });

test("every banner status has a short label of at most 13 characters and keeps its full wording and tone", () => {
  const cases: Array<[CaptainTaskItem, string, string, string]> = [
    [task({ ready: true, status: "in_review" }), "Ready", "Waiting on ship", "success"],
    [
      task({
        ready: true,
        crew: makeCrew("idle", "Implement", undefined, { since: NOW, reportedAt: NOW }),
      }),
      "Ready",
      "Waiting on ship",
      "success",
    ],
    [task({ crew: makeCrew("needs-input") }), "Needs you", "Implement needs input", "warning"],
    [task({ crew: makeCrew("errored", "Review") }), "Errored", "Review errored", "destructive"],
    [task({ crew: makeCrew("working") }), "Working", "Implement working", "active"],
    [task({ crew: makeCrew("working", null) }), "Working", "Crew working", "active"],
    [task({ crew: makeCrew("working", "Review") }), "Reviewing", "Review running", "active"],
    [
      task({
        crew: makeCrew("idle", "Implement", undefined, { since: NOW - 10, reportedAt: NOW }),
      }),
      "Needs Captain",
      "Implement waiting on Captain",
      "active",
    ],
    [task({ crew: makeCrew("idle") }), "Idle", "Implement idle", "muted"],
    [task({ status: "in_review" }), "In review", "In review", "muted"],
    [task(), "In progress", "In progress", "muted"],
  ];
  for (const [input, label, full, tone] of cases) {
    expect(formatActiveTaskState(input)).toEqual({ label, full, tone });
    expect(label.length).toBeLessThanOrEqual(13);
  }
});
