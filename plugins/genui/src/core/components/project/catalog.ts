// BB's own state for the reply's thread (the first three, so the model writes no
// data at all), and reports read with Load().
import { label, type CatalogComponentSpec } from "../spec";

export const PROJECT = {
  Changes: {
    group: "Project",
    evidence: true,
    params: [
      { name: "target", kind: "string", optional: true },
      { name: "paths", kind: "list", optional: true },
    ],
    summary:
      "files changed in this thread's checkout with +/- and diffs; target: omit for the branch's work incl. uncommitted, \"uncommitted\", or a git commit sha from `git rev-parse --short <branch>`; paths filters",
  },
  Commits: {
    group: "Project",
    params: [{ name: "limit", kind: "number", optional: true }],
    summary: "this branch's commits since the default branch, each opening its changes",
  },
  // Local (bb-plugins): retired on 2026-11-15 for Source Control's card; old replies still name it.
  PullRequest: {
    group: "Project",
    retired: true,
    params: [{ name: "refs", kind: "list", optional: true }],
    summary: 'pull request links; refs: ["o/r#1", url]',
  },
  Threads: {
    group: "Project",
    params: [{ name: "ids", kind: "list", optional: true }],
    summary: "live status of BB threads; omit ids for this thread's subthreads",
  },
  Tests: {
    group: "Project",
    params: [
      { name: "results", kind: "any" },
      { name: "title", kind: "string", optional: true },
    ],
    summary:
      "a Load()ed test report, or [{name, status: passed|failed|skipped, message?, file?, line?}]",
  },
  Json: {
    group: "Project",
    params: [{ name: "value", kind: "any" }, label],
    summary: "collapsible JSON explorer; Load() a big file instead of retyping it",
  },
} as const satisfies Record<string, CatalogComponentSpec>;
