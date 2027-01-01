// What an agent reports about its own work: the handoff, what is waiting, the
// subagents it ran, and a step's tries. Taught in the code-work section beside
// Evidence.
import type { CatalogComponentSpec } from "../spec";

export const AGENT = {
  Handoff: {
    group: "Agent",
    evidence: true,
    proseStreaming: true,
    params: [
      { name: "asked", kind: "text" },
      {
        name: "status",
        kind: "enum",
        optional: true,
        values: ["done", "partial", "blocked", "in_progress", "running", "passed"],
      },
      { name: "tried", kind: "list", optional: true },
      { name: "stopped", kind: "text", optional: true },
      { name: "questions", kind: "list", optional: true },
      { name: "actions", kind: "nodes", optional: true },
    ],
    summary:
      "tried [{text, status?: done|partial|failed|skipped|in_progress|running|passed, note?}], actions [Button]",
  },
  Waiting: {
    group: "Agent",
    params: [{ name: "items", kind: "list" }],
    summary:
      "[{what, on: you|ci|thread|person|review|external|timer, who?, since?: ISO | waited?: s, note?, action?: Button}]",
  },
  Agents: {
    group: "Agent",
    params: [
      { name: "agents", kind: "list" },
      { name: "title", kind: "string", optional: true },
    ],
    summary:
      "[{name, type?, status: done|running|failed|waiting|stopped, on?: you, duration?: s, steps?, result?, children?}]",
  },
  Retries: {
    group: "Agent",
    params: [
      { name: "attempts", kind: "list" },
      { name: "title", kind: "string", optional: true },
      { name: "limit", kind: "number", optional: true },
    ],
    summary: "[{status: failed|passed|running, error?, at?, duration?: s, waited?: s}]",
  },
} as const satisfies Record<string, CatalogComponentSpec>;
