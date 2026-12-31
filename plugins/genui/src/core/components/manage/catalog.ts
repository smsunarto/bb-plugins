// Planning and tracking, plus BB's own environments.
import type { CatalogComponentSpec } from "../spec";

export const MANAGE = {
  Board: {
    group: "Manage",
    params: [
      { name: "items", kind: "any" },
      { name: "columns", kind: "list", optional: true },
    ],
    summary: "kanban: [{title, status, …}] or a Load()ed task/issue list",
  },
  Roadmap: {
    group: "Manage",
    params: [{ name: "items", kind: "list" }],
    summary: "Gantt [{title, start, end, lane?, status?, milestone?}], dates yyyy-mm-dd",
  },
  Status: {
    group: "Manage",
    params: [{ name: "items", kind: "list" }],
    summary:
      "health [{name, status: on-track|at-risk|off-track|done, progress?, owner?, due?, note?}]",
  },
  Plan: {
    group: "Manage",
    keyed: true,
    asks: true,
    params: [
      { name: "steps", kind: "list" },
      { name: "submit", kind: "string", optional: true, legacy: true },
    ],
    summary: "steps the user approves first [{title, detail?, files?, risk?, estimate?}]",
  },
  Decision: {
    group: "Manage",
    keyed: true,
    asks: true,
    params: [
      { name: "options", kind: "list" },
      { name: "criteria", kind: "list" },
    ],
    summary:
      "options [{name, scores: 1-5 per criterion, pros?, cons?}] vs criteria; user tunes weights",
  },
  Estimate: {
    group: "Manage",
    params: [
      { name: "tasks", kind: "list" },
      { name: "unit", kind: "string", optional: true },
    ],
    summary: "three-point effort [{title, low, high, likely?}]: P50/P90 total",
  },
  Environments: {
    group: "Manage",
    params: [],
    summary: "this project's worktrees: branch, threads, changes, PR",
  },
} as const satisfies Record<string, CatalogComponentSpec>;
