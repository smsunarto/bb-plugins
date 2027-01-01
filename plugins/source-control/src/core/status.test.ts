import { describe, expect, test } from "vite-plus/test";
import { makeBranch, makePullRequest } from "../../test/builders.ts";
import type { Branch, PullRequest } from "./change.ts";
import { shipPath, type ChangeSummary } from "./status.ts";

const branch = (overrides: Partial<Branch> = {}): Branch =>
  makeBranch({
    head: "c0ffee",
    remote: { ref: "origin/scott/forge-host", name: "scott/forge-host" },
    status: "pushed",
    push: "none",
    ahead: 0,
    commits: [{ id: "c0ffee", subject: "Route gh", createdAt: null, conflicted: false }],
    moreCommits: 2,
    ...overrides,
  });

const pr = (overrides: Partial<PullRequest> = {}): PullRequest =>
  makePullRequest({
    reviewDecision: "review-required",
    checks: { passed: 9, failed: 0, pending: 2 },
    ...overrides,
  });

function summary(overrides: Partial<ChangeSummary> = {}): ChangeSummary {
  return {
    key: null,
    branch: branch(),
    onGitHub: true,
    uncommitted: 3,
    conflicted: false,
    pullRequest: pr(),
    findings: 0,
    ...overrides,
  };
}

const settled = { passed: 9, failed: 0, pending: 0 };
const approved = pr({ isDraft: false, reviewDecision: "approved", approvals: 1, checks: settled });

/** Board B's change: a draft with 2 checks running, 3 files uncommitted. */
const BOARD_B = summary();
const LOCAL = summary({
  branch: branch({ status: "unpushed", remote: null }),
  pullRequest: null,
  uncommitted: 0,
});
const NOT_COMMITTED = summary({
  branch: branch({ commits: [], moreCommits: 0, status: "empty", remote: null }),
  pullRequest: null,
});
const FAILING = summary({
  pullRequest: pr({ isDraft: false, checks: { passed: 7, failed: 2, pending: 0 } }),
});
const READY = summary({ pullRequest: approved, uncommitted: 0 });
const MERGED = summary({ pullRequest: pr({ state: "merged", isDraft: false, approvals: 1 }) });
const CHANGES = summary({
  pullRequest: pr({ isDraft: false, reviewDecision: "changes-requested", checks: settled }),
});

describe("ship path", () => {
  const states = (s: ChangeSummary) => shipPath(s).map((step) => `${step.label}:${step.state}`);

  test.each([
    [
      "no GitHub remote and no remote at all: it ends at Committed",
      summary({ ...LOCAL, onGitHub: false, pullRequest: null }),
      ["Committed:done"],
    ],
    [
      "no GitHub remote, pushed to another remote: it ends at Pushed",
      summary({
        branch: branch({ status: "pushed", remote: { ref: "origin/x", name: "x" } }),
        onGitHub: false,
        pullRequest: null,
        uncommitted: 0,
      }),
      ["Committed:done", "Pushed:done"],
    ],
    [
      "no GitHub remote, never pushed but a push remote waits: it goes on to Pushed",
      summary({
        branch: branch({ status: "unpushed", remote: null, push: "push" }),
        onGitHub: false,
        pullRequest: null,
        uncommitted: 0,
      }),
      ["Committed:done", "Pushed:current"],
    ],
    [
      "board B: a draft whose checks run, with 3 files still uncommitted",
      BOARD_B,
      [
        "Committed:current",
        "Pushed:done",
        "Draft, waiting on you:current",
        "Checks:running",
        "Approval:todo",
        "Merged:todo",
      ],
    ],
    [
      "someone else's pull request, with no checkout here",
      summary({
        branch: null,
        uncommitted: 0,
        pullRequest: pr({ isDraft: false, checks: settled }),
      }),
      [
        "Committed:done",
        "Pushed:done",
        "Ready for review:done",
        "Checks:done",
        "Approval:todo",
        "Merged:todo",
      ],
    ],
    [
      "local commits, never pushed",
      LOCAL,
      [
        "Committed:done",
        "Pushed:current",
        "Pull request:todo",
        "Checks:todo",
        "Approval:todo",
        "Merged:todo",
      ],
    ],
    [
      "only uncommitted work",
      NOT_COMMITTED,
      [
        "Committed:current",
        "Pushed:todo",
        "Pull request:todo",
        "Checks:todo",
        "Approval:todo",
        "Merged:todo",
      ],
    ],
    [
      "failing checks",
      summary({ ...FAILING, uncommitted: 0 }),
      [
        "Committed:done",
        "Pushed:done",
        "Ready for review:done",
        "Checks:failed",
        "Approval:todo",
        "Merged:todo",
      ],
    ],
    [
      "approved and green",
      READY,
      [
        "Committed:done",
        "Pushed:done",
        "Ready for review:done",
        "Checks:done",
        "Approved:done",
        "Merged:todo",
      ],
    ],
    [
      "changes requested",
      summary({ ...CHANGES, uncommitted: 0 }),
      [
        "Committed:done",
        "Pushed:done",
        "Ready for review:done",
        "Checks:done",
        "Changes requested:failed",
        "Merged:todo",
      ],
    ],
    [
      "merged",
      MERGED,
      [
        "Committed:done",
        "Pushed:done",
        "Opened:done",
        "Checks:running",
        "Approved:done",
        "Merged:done",
      ],
    ],
  ])("%s", (_name, input, expected) => {
    expect(states(input)).toEqual(expected);
  });
});

// ── Compact row contract ───────────────────────────────────────────────
