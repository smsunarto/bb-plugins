import { describe, expect, test } from "vitest";
import { z } from "zod";
import type { Branch, CheckoutChange, PullRequest, WorkspaceValue } from "./change.ts";
import type { ChangeKey } from "./ids.ts";
import {
  attentionChips,
  headerLabel,
  primaryAction,
  rememberedStatus,
  shipPath,
  sortKey,
  statusLine,
  threadStatus,
  threadStatusSchema,
  type ChangeSummary,
} from "./status.ts";

function branch(overrides: Partial<Branch> = {}): Branch {
  return {
    name: "scott/forge-host",
    head: "c0ffee",
    remote: { ref: "origin/scott/forge-host", name: "scott/forge-host" },
    status: "pushed",
    push: "none",
    ahead: 0,
    behind: 0,
    newUpstream: 0,
    reviewId: null,
    commits: [{ id: "c0ffee", subject: "Route gh", createdAt: null, conflicted: false }],
    moreCommits: 2,
    upstreamCommits: [],
    ...overrides,
  };
}

function pr(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    number: 482,
    url: "https://github.com/smsunarto/bb-plugins/pull/482",
    title: "Route gh through the checkout host",
    state: "open",
    isDraft: true,
    headRefOid: "c0ffee",
    baseRef: "main",
    reviewDecision: "review-required",
    approvals: 0,
    mergeable: "mergeable",
    additions: 412,
    deletions: 96,
    changedFiles: 14,
    commits: 3,
    checks: { passed: 9, failed: 0, pending: 2 },
    ...overrides,
  };
}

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
const CONFLICTED = summary({ conflicted: true });
/** #156 as bb showed it: "Conflicts with main" while 4 checks failed. */
const CONFLICTS = summary({
  pullRequest: pr({
    isDraft: false,
    mergeable: "conflicting",
    checks: { passed: 5, failed: 4, pending: 0 },
  }),
});
const CONFLICTS_APPROVED = summary({
  pullRequest: pr({ ...approved, mergeable: "conflicting" }),
  uncommitted: 0,
});
const MERGEABLE_UNKNOWN = summary({
  pullRequest: pr({ ...approved, mergeable: "unknown" }),
  uncommitted: 0,
});
const FINDINGS = summary({ findings: 4 });
const PUSHED_NO_PR = summary({ pullRequest: null, uncommitted: 0 });
const REVIEW = summary({ pullRequest: pr({ isDraft: false, checks: settled }) });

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

  test("uncommitted files keep Committed current, counted, until the pull request is over", () => {
    expect(shipPath(BOARD_B)[0]).toMatchObject({
      state: "current",
      detail: [{ text: "3 uncommitted", tone: "warning" }],
    });
    expect(shipPath(MERGED)[0]).toMatchObject({ state: "done", detail: [] });
  });

  test("the checks step counts running then passed, as board A draws it", () => {
    expect(shipPath(BOARD_B)[3]!.detail).toEqual([
      { text: "2 running", tone: "warning" },
      { text: "· 9 passed", tone: "muted" },
    ]);
  });

  test.each([
    [
      "conflicts with the base",
      CONFLICTS,
      "failed",
      [{ text: "Conflicts with main", tone: "error" }],
    ],
    [
      "conflicts, approved",
      CONFLICTS_APPROVED,
      "failed",
      [{ text: "Conflicts with main", tone: "error" }],
    ],
    ["merged", MERGED, "done", []],
  ] as const)("the merged step: %s", (_, summary, state, detail) => {
    expect(shipPath(summary)[5]).toMatchObject({ state, detail });
  });
});

describe("attention chips", () => {
  test.each([
    ["board B", BOARD_B, ["2 checks running"]],
    ["findings come first, count first", FINDINGS, ["4 findings", "2 checks running"]],
    ["failing checks", FAILING, ["2 checks failed"]],
    ["approved and green", READY, ["Ready to merge", "Passed"]],
    ["changes requested", CHANGES, ["Changes requested", "Passed"]],
    ["conflicted", CONFLICTED, ["Conflicted", "2 checks running"]],
    [
      "conflicts with the base rank above failed checks",
      CONFLICTS,
      ["Conflicts with main", "4 checks failed"],
    ],
    [
      "conflicts keep an approved PR from ready",
      CONFLICTS_APPROVED,
      ["Conflicts with main", "Passed"],
    ],
    ["mergeable not computed yet is not ready", MERGEABLE_UNKNOWN, ["Passed"]],
    ["local", LOCAL, ["Unpushed"]],
    ["merged", MERGED, ["Merged"]],
    [
      "closed short-circuits stale check/conflict chips",
      summary({
        conflicted: true,
        pullRequest: pr({
          state: "closed",
          mergeable: "conflicting",
          reviewDecision: "changes-requested",
          checks: { passed: 1, failed: 2, pending: 1 },
        }),
      }),
      ["Closed"],
    ],
    [
      "unknown branch status counts as unpushed",
      summary({ branch: branch({ status: "unknown" }), pullRequest: null, uncommitted: 0 }),
      ["Unpushed"],
    ],
    ["pushed, no pull request", PUSHED_NO_PR, []],
  ])("%s", (_name, input, expected) => {
    expect(attentionChips(input).map((chip) => chip.label)).toEqual(expected);
  });

  test("tones follow the boards: running warns, failed errs, passed succeeds", () => {
    expect(attentionChips(FAILING)[0]).toMatchObject({ tone: "error", icon: "cross" });
    expect(attentionChips(BOARD_B)[0]).toMatchObject({ tone: "warning", icon: "dot" });
    expect(attentionChips(READY)[1]).toMatchObject({ tone: "success", icon: "check" });
  });
});

describe("phone status line", () => {
  test.each([
    ["board D: a draft with findings", FINDINGS, "Draft · 4 findings to settle"],
    ["a draft whose checks run", BOARD_B, "Draft · 2 checks running"],
    ["local", LOCAL, "Unpushed"],
    ["only uncommitted work", NOT_COMMITTED, "3 uncommitted"],
    ["failing checks", FAILING, "2 checks failed"],
    [
      "one failing check",
      summary({ pullRequest: pr({ checks: { passed: 1, failed: 1, pending: 0 } }) }),
      "1 check failed",
    ],
    ["approved and green", READY, "Ready to merge"],
    ["changes requested", CHANGES, "Changes requested"],
    ["waiting on review", REVIEW, "Review requested"],
    ["pushed, no pull request", PUSHED_NO_PR, "Pushed, no pull request"],
    [
      "unknown branch status reads as Unpushed",
      summary({ branch: branch({ status: "unknown" }), pullRequest: null, uncommitted: 0 }),
      "Unpushed",
    ],
    ["pushed, GitHub not read yet", summary({ pullRequest: undefined, uncommitted: 0 }), "Pushed"],
    ["merged", MERGED, "Merged"],
    ["conflicted", CONFLICTED, "Conflicted"],
    ["conflicts with the base, over failed checks", CONFLICTS, "Conflicts with main"],
    ["conflicts on an approved PR", CONFLICTS_APPROVED, "Conflicts with main"],
    [
      "conflicts on a merged PR are over",
      summary({ pullRequest: pr({ state: "merged", mergeable: "conflicting" }) }),
      "Merged",
    ],
  ])("%s", (_name, input, expected) => {
    expect(statusLine(input)).toBe(expected);
  });
});

describe("thread header label", () => {
  test.each([
    ["a draft whose checks run", BOARD_B, "#482 · Draft · 2 checks running"],
    ["failing checks", FAILING, "#482 · 2 checks failed"],
    ["approved and green", READY, "#482 · Ready to merge"],
    ["merged", MERGED, "#482 · Merged"],
    ["conflicts with the base", CONFLICTS, "#482 · Conflicts with main"],
    ["local: no pull request to number", LOCAL, "Unpushed"],
    ["only uncommitted work", NOT_COMMITTED, "3 uncommitted"],
    ["pushed, no pull request", PUSHED_NO_PR, "Pushed, no pull request"],
    [
      "unknown branch status reads as Unpushed",
      summary({ branch: branch({ status: "unknown" }), pullRequest: null, uncommitted: 0 }),
      "Unpushed",
    ],
    ["pushed, GitHub not read yet", summary({ pullRequest: undefined, uncommitted: 0 }), "Pushed"],
  ])("%s", (_name, input, expected) => {
    expect(headerLabel(input)).toBe(expected);
  });
});

describe("primary action", () => {
  test.each([
    ["board B: a draft", BOARD_B, "markReady"],
    ["unpushed commits come first", summary({ branch: branch({ status: "ahead" }) }), "push"],
    ["local", LOCAL, "push"],
    ["approved and green", READY, "merge"],
    ["waiting on review", REVIEW, null],
    ["merged", MERGED, null],
    ["conflicted", CONFLICTED, null],
    ["conflicts with the base", CONFLICTS, null],
    ["approved but conflicting is not mergeable", CONFLICTS_APPROVED, null],
    ["approved, mergeable not computed yet", MERGEABLE_UNKNOWN, null],
    ["no GitHub remote", summary({ ...LOCAL, onGitHub: false }), null],
    ["pushed, no pull request", PUSHED_NO_PR, "ship"],
    [
      "pushed and behind, no pull request",
      summary({ pullRequest: null, branch: branch({ status: "behind" }) }),
      "ship",
    ],
    ["pushed, GitHub not read yet", summary({ pullRequest: undefined }), null],
    [
      "integrated, no pull request",
      summary({ pullRequest: null, branch: branch({ status: "integrated" }) }),
      null,
    ],
    ["pushed, no GitHub remote", summary({ pullRequest: null, onGitHub: false }), null],
  ])("%s", (_name, input, expected) => {
    expect(primaryAction(input)?.kind ?? null).toBe(expected);
  });
});

describe("sort key", () => {
  test("what needs its owner sorts first, what is done last", () => {
    const ordered = [
      CONFLICTED,
      CONFLICTS,
      FAILING,
      CHANGES,
      BOARD_B,
      LOCAL,
      READY,
      PUSHED_NO_PR,
      REVIEW,
      MERGED,
    ];
    expect(ordered.map(sortKey)).toEqual([0, 0, 1, 1, 2, 2, 3, 5, 6, 9]);
    expect(sortKey(summary({ pullRequest: pr({ isDraft: false }) }))).toBe(4);
  });
});

// ── Compact row contract ───────────────────────────────────────────────

/** The row as Tasks reads it (plugins/scott-tasks/shared/source-control.ts): fields it does not know pass. */
const tasksRowSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending") }),
  z.object({ state: z.literal("none") }),
  z.object({
    state: z.literal("change"),
    pullRequest: z
      .object({
        url: z.url(),
        number: z.number().int().positive(),
        title: z.string(),
        state: z.enum(["open", "draft", "merged", "closed"]),
      })
      .nullable(),
  }),
]);

const KEY = "gh:smsunarto/bb-plugins:smsunarto:scott/forge-host" as ChangeKey;
const offline = { kind: "host-offline", host: "studio-mac" } as const;

function checkoutRow(forge: CheckoutChange["forge"], name: string | null = "scott/forge-host") {
  const only = branch();
  const workspace: WorkspaceValue = {
    provider: "git",
    path: "/Users/scott/bb-plugins",
    commonDir: "/Users/scott/bb-plugins/.git",
    checkedOut: name,
    github: { repo: { owner: "smsunarto", name: "bb-plugins" }, headOwner: "smsunarto" },
    uncommitted: [],
    moreUncommitted: 0,
    conflicted: [],
    stacks: [{ key: only.name, branches: [only], assigned: [] }],
    target: { ref: "origin/main", head: "aaa111", behind: 0, base: null, lastFetched: null },
  };
  return {
    state: "checkout",
    placement: {
      hostId: "host-a",
      hostName: "studio-mac",
      path: workspace.path,
      environmentId: "e",
    },
    readAsGit: false,
    branch: name,
    key: name ? KEY : null,
    local: { read: { value: workspace, at: 1 }, problem: null },
    forge,
  } satisfies CheckoutChange;
}

describe("compact row", () => {
  test("says whether GitHub answered: read, not yet read, or failed with the last good answer", () => {
    const read = threadStatus(checkoutRow({ read: { value: pr(), at: 5 }, problem: null }));
    const unread = threadStatus(checkoutRow({ read: null, problem: null }));
    const stale = threadStatus(checkoutRow({ read: { value: pr(), at: 5 }, problem: offline }));
    const never = threadStatus(checkoutRow({ read: null, problem: offline }));
    expect(read).toMatchObject({ source: "checkout", forge: { state: "read", at: 5 } });
    expect(read).toMatchObject({ pullRequest: { number: 482, state: "draft" } });
    // Not yet read and no pull request both carry a null pull request; the forge state tells them apart.
    expect(unread).toMatchObject({ pullRequest: null, forge: { state: "unread" } });
    expect(stale).toMatchObject({
      pullRequest: { number: 482 },
      forge: { state: "failed", at: 5, problem: offline },
    });
    expect(never).toMatchObject({
      pullRequest: null,
      forge: { state: "failed", at: null, problem: offline },
    });
  });

  test("a thread on no branch has no pull request to read", () => {
    const row = threadStatus(checkoutRow({ read: null, problem: null }, null));
    expect(row).toMatchObject({ key: null, branch: null, forge: { state: "unsupported" } });
  });

  test("a remembered Change says only what GitHub said", () => {
    const open = rememberedStatus(KEY, "scott/forge-host", {
      read: { value: pr(), at: 5 },
      problem: null,
    });
    expect(open).toMatchObject({
      state: "change",
      key: KEY,
      branch: "scott/forge-host",
      pullRequest: { number: 482, state: "draft" },
      source: "remembered",
      forge: { state: "read", at: 5 },
    });
    const none = rememberedStatus(KEY, "scott/forge-host", {
      read: { value: null, at: 5 },
      problem: null,
    });
    expect(none).toMatchObject({ pullRequest: null, line: "No pull request" });
    const unread = rememberedStatus(KEY, "scott/forge-host", { read: null, problem: null });
    expect(unread).toMatchObject({ line: "Not read yet", forge: { state: "unread" } });
  });

  test("every row parses as the contract says and as Tasks reads it", () => {
    const rows = [
      threadStatus(checkoutRow({ read: { value: pr(), at: 5 }, problem: offline })),
      threadStatus(checkoutRow({ read: null, problem: null }, null)),
      threadStatus({ state: "none", reason: "gone" }),
      threadStatus({ state: "pending" }),
      rememberedStatus(KEY, "scott/forge-host", {
        read: { value: pr({ state: "merged", isDraft: false }), at: 5 },
        problem: null,
      }),
    ];
    for (const row of rows) {
      expect(threadStatusSchema.parse(row)).toEqual(row);
      expect(tasksRowSchema.safeParse(row).success).toBe(true);
    }
    expect(tasksRowSchema.parse(rows[4])).toMatchObject({ pullRequest: { state: "merged" } });
  });
});
