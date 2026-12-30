import { expect, test } from "vite-plus/test";
import type { CaptainTaskItem } from "../contract/rpc.ts";
import { formatActiveTaskState } from "./task-status.tsx";
import { makeCrew, makeTaskItem } from "../../test/app-fixtures.ts";

const NOW = Date.now();
const task = (overrides: Partial<CaptainTaskItem> = {}): CaptainTaskItem =>
  makeTaskItem({ key: "BBP-1", title: "A task", crew: null, updatedAt: NOW, ...overrides });

test("a task says what it waits for in one or two words, and lights that word's bar", () => {
  const reported = (role: string) =>
    makeCrew("idle", role, undefined, { since: NOW - 10, reportedAt: NOW });
  const cases: Array<[CaptainTaskItem, string, string, string, string]> = [
    [task({ ready: true, status: "in_review" }), "Ready", "Waiting on ship", "success", "Merge"],
    [
      task({ ready: true, crew: reported("Implement") }),
      "Ready",
      "Waiting on ship",
      "success",
      "Merge",
    ],
    [
      task({ crew: makeCrew("needs-input") }),
      "Needs you",
      "Implement needs input",
      "warning",
      "Build",
    ],
    [
      task({ crew: makeCrew("errored", "Review") }),
      "Errored",
      "Review errored",
      "destructive",
      "Review",
    ],
    [
      task({ crew: makeCrew("stopped") }),
      "Stopped",
      "Implement stopped until you continue it",
      "muted",
      "Build",
    ],
    [task({ crew: makeCrew("working") }), "Build", "Implement working", "active", "Build"],
    [task({ crew: makeCrew("working", null) }), "Build", "Crew working", "active", "Build"],
    // The user answered Ship.
    [
      task({ ready: true, review: "approved", crew: reported("Implement") }),
      "Merge",
      "You answered Ship, Captain is merging",
      "success",
      "Merge",
    ],
    // A review passed, then crew was put on the change again: first at work, then done.
    [
      task({ ready: true, review: "reopened", crew: makeCrew("working") }),
      "Updating",
      "Implement updating the change",
      "active",
      "Merge",
    ],
    [
      task({ ready: true, review: "reopened", crew: reported("Implement") }),
      "Needs Captain",
      "Implement waiting on Captain",
      "muted",
      "Merge",
    ],
    [
      task({ ready: true, review: "reopened", crew: makeCrew("working", "Review") }),
      "Review",
      "Review running",
      "active",
      "Review",
    ],
    [task({ crew: makeCrew("working", "Review") }), "Review", "Review running", "active", "Review"],
    [
      task({ crew: reported("Implement") }),
      "Needs Captain",
      "Implement waiting on Captain",
      "muted",
      "Build",
    ],
    [
      task({ crew: reported("Review") }),
      "Needs Captain",
      "Review waiting on Captain",
      "muted",
      "Review",
    ],
    [
      task({ review: "findings", crew: reported("Review") }),
      "Findings",
      "Review found something, waiting on Captain",
      "muted",
      "Review",
    ],
    [
      task({ review: "findings", crew: makeCrew("working") }),
      "Findings",
      "Review found something, Implement working on it",
      "active",
      "Review",
    ],
    [
      task({ review: "findings", crew: makeCrew("idle") }),
      "Findings",
      "Review found something, Implement idle",
      "muted",
      "Review",
    ],
    [
      task({ review: "findings" }),
      "Findings",
      "Review found something, waiting on Captain",
      "muted",
      "Review",
    ],
    // What holds the crew comes before what the last review found.
    [
      task({ review: "findings", crew: makeCrew("working", "Review") }),
      "Review",
      "Review running",
      "active",
      "Review",
    ],
    [
      task({ review: "findings", crew: makeCrew("needs-input") }),
      "Needs you",
      "Implement needs input",
      "warning",
      "Review",
    ],
    [task({ crew: makeCrew("idle") }), "Idle", "Implement idle", "muted", "Build"],
    [task({ status: "in_review" }), "In review", "In review", "muted", "Review"],
    [task(), "In progress", "In progress", "muted", "Build"],
  ];
  for (const [input, label, full, tone, phase] of cases)
    expect(formatActiveTaskState(input)).toEqual({ label, full, tone, phase });
});
