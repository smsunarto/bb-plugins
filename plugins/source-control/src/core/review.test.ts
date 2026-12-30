import { describe, expect, test } from "vite-plus/test";
import { makeBranch, makeChangeRow, makeWorkspace } from "../../test/builders.ts";
import type { ChangeKey } from "./ids.ts";
import {
  mergeChanges,
  parseChangeKey,
  parseReviewPath,
  reviewPath,
  startsCollapsed,
  type ChangeRow,
  lineTone,
  workspaceRows,
} from "./review.ts";
import type { Branch, WorkspaceValue } from "./change.ts";

const key = (raw: string) => raw as ChangeKey;

const row = (overrides: Partial<ChangeRow> & { key: ChangeKey }): ChangeRow =>
  makeChangeRow({
    title: "t",
    branch: overrides.key.split(":").at(-1)!,
    author: null,
    state: "local",
    sort: 5,
    updatedAt: null,
    ...overrides,
  });

describe("ChangeKey", () => {
  test.each([
    [
      "gh:smsunarto/bb-plugins:smsunarto:scott/route-gh",
      {
        kind: "gh",
        repo: { owner: "smsunarto", name: "bb-plugins" },
        headOwner: "smsunarto",
        branch: "scott/route-gh",
      },
    ],
    [
      "local:host-a:/srv/a:b/.git:feature",
      { kind: "local", hostId: "host-a", commonDir: "/srv/a:b/.git", branch: "feature" },
    ],
    ["gh:nope", null],
  ])("%s", (raw, expected) => {
    expect(parseChangeKey(key(raw))).toEqual(expected);
  });
});

describe("mergeChanges", () => {
  const A = key("gh:smsunarto/bb-plugins:smsunarto:a");
  const B = key("gh:smsunarto/bb-plugins:smsunarto:b");
  const C = key("gh:smsunarto/bb-plugins:smsunarto:c");
  const X = key("gh:acme/api:acme:x");
  const stack = (position: number) => ({ id: "s1", position, size: 2 });
  const host = [
    row({ key: A, hostId: "h1", stack: stack(2), sort: 2 }),
    row({ key: B, hostId: "h1", stack: stack(1), sort: 4 }),
    row({ key: C, hostId: "h2", sort: 1 }),
  ];
  const inbox = [
    row({ key: A, number: 482, state: "draft", line: "Draft", mine: true, sort: 2, hostId: null }),
    row({ key: X, repo: "acme/api", number: 77, state: "open", mine: false, asked: true, sort: 0 }),
  ];

  test("one row per key: the forge's pull request, the checkout's stack and host", () => {
    const merged = mergeChanges([host, inbox], "all");
    const a = merged.order.find((each) => each.key === A)!;
    expect(a).toMatchObject({
      number: 482,
      state: "draft",
      hostId: "h1",
      hosts: ["h1"],
      stack: stack(2),
    });
    expect(merged.counts).toEqual({ all: 4, mine: 3, asked: 1 });
  });

  test("shelves by repository, closest to shipping first; a stack keeps bottom last", () => {
    const merged = mergeChanges([host, inbox], "all");
    expect(merged.shelves.map((shelf) => shelf.repo)).toEqual(["acme/api", "smsunarto/bb-plugins"]);
    const shelf = merged.shelves[1]!;
    expect(
      shelf.groups.map((group) => ("rows" in group ? group.rows.map((r) => r.key) : group.key)),
    ).toEqual([C, [A, B]]);
  });

  test.each(["merged", "closed"] as const)(
    "a %s pull request is left out, even when a checkout still has its branch",
    (state) => {
      const merged = mergeChanges(
        [[row({ key: C, hostId: "h2" })], [row({ key: C, number: 9, state, sort: 9 })]],
        "all",
      );
      expect(merged.order).toEqual([]);
      expect(merged.counts).toEqual({ all: 0, mine: 0, asked: 0 });
    },
  );

  test("filters keep their counts", () => {
    const asked = mergeChanges([host, inbox], "asked");
    expect(asked.order.map((each) => each.key)).toEqual([X]);
    expect(asked.counts).toEqual({ all: 4, mine: 3, asked: 1 });
  });

  const failed = { id: "failed", label: "1 check failed", tone: "error", icon: "cross" } as const;
  const passed = { id: "passed", label: "Passed", tone: "success", icon: "check" } as const;
  test.each([
    ["after problems, before good news", "open", [failed, passed], ["failed", "asked", "passed"]],
    ["alone", "open", [], ["asked"]],
    ["not on a draft", "draft", [passed], ["passed"]],
  ] as const)("an asked pull request says so: %s", (_, state, chips, ids) => {
    const merged = mergeChanges(
      [[row({ key: X, number: 77, state, asked: true, chips: [...chips] })]],
      "all",
    );
    expect(merged.order[0]!.chips.map((chip) => chip.id)).toEqual(ids);
  });
});

describe("deep links", () => {
  const K = key("gh:smsunarto/bb-plugins:smsunarto:scott/route-gh");
  // bb encodes each segment of what toPluginPanel is given once more.
  const viaBb = (subPath: string) => subPath.split("/").map(encodeURIComponent).join("/");

  test.each([
    [{ key: K }, { key: K, tab: "overview", commit: null, path: null, line: null }],
    [
      { key: K, tab: "files" as const, path: "src/a b/c.ts", line: 46 },
      { key: K, tab: "files", commit: null, path: "src/a b/c.ts", line: 46 },
    ],
    [
      { key: K, tab: "commits" as const, commit: "c0ffee" },
      { key: K, tab: "commits", commit: "c0ffee", path: null, line: null },
    ],
  ])("%o round-trips", (location, expected) => {
    expect(parseReviewPath(viaBb(reviewPath(location)))).toEqual(expected);
  });

  test("anything else is the list", () => {
    expect(parseReviewPath("")).toMatchObject({ key: null });
    expect(parseReviewPath("c/%E0%A4%A")).toMatchObject({ key: null });
  });
});

test.each([
  ["pnpm-lock.yaml", true],
  ["apps/web/package-lock.json", true],
  ["dist/app.js", true],
  ["src/app.min.js", true],
  ["src/app.ts", false],
])("%s starts collapsed: %s", (path, expected) => {
  expect(startsCollapsed(path)).toBe(expected);
});

describe("the phone line's tone", () => {
  const chip = (id: string, tone: "neutral" | "warning" | "error" | "success" | "merged") =>
    ({ id, label: id, tone, icon: null }) as const;
  test.each([
    ["my own pull request waiting on review", [chip("passed", "success")], "neutral"],
    ["my own pull request with checks running", [chip("running", "warning")], "neutral"],
    ["a review asked of me", [chip("asked", "warning"), chip("passed", "success")], "warning"],
    ["failed checks win over an ask", [chip("failed", "error"), chip("asked", "warning")], "error"],
    ["ready to merge", [chip("ready", "success"), chip("passed", "success")], "success"],
    ["merged", [chip("merged", "merged")], "merged"],
    ["local, not pushed", [chip("local", "neutral")], "neutral"],
  ] as const)("%s", (_, chips, tone) => {
    expect(lineTone({ chips: [...chips] })).toBe(tone);
  });
});

describe("workspaceRows", () => {
  const branch = (name: string, commits: number): Branch =>
    makeBranch({
      name,
      head: commits > 0 ? "c0ffee" : null,
      status: commits > 0 ? "unpushed" : "empty",
      push: "none",
      ahead: 0,
      commits: Array.from({ length: commits }, (_, n) => ({
        id: `c0ffee${n}`,
        subject: `${name} commit ${n}`,
        createdAt: null,
        conflicted: false,
      })),
    });

  const stackWorkspace = (branches: Branch[], uncommitted = 0): WorkspaceValue =>
    makeWorkspace({
      path: "/srv/bb-plugins",
      checkedOut: null,
      github: null,
      uncommitted: Array.from({ length: uncommitted }, (_, n) => ({
        path: `f${n}.ts`,
        kind: "modified" as const,
      })),
      stacks: [{ key: branches.at(-1)!.name, branches }],
      target: { ref: "origin/main", head: "aaa111", behind: 0, base: null, lastFetched: null },
    });

  const rows = (workspace: WorkspaceValue, listed: boolean) =>
    workspaceRows({ hostId: "h1", workspace, forgeOf: () => null, listed });

  test("the nav's rows leave out empty branches and count the stack without them", () => {
    const workspace = stackWorkspace([
      branch("empty-top", 0),
      branch("work", 2),
      branch("base", 1),
    ]);
    const listed = rows(workspace, true);
    expect(listed.map((row) => [row.branch, row.stack?.position, row.stack?.size])).toEqual([
      ["work", 2, 2],
      ["base", 1, 2],
    ]);
    // A link still resolves the empty branch.
    expect(rows(workspace, false).map((row) => row.branch)).toContain("empty-top");
  });

  test("an empty branch stays listed only while it holds uncommitted work of its own", () => {
    const workspace = stackWorkspace([branch("fresh", 0)], 1);
    // A checkout with no current branch has no owner for edits.
    expect(rows(workspace, true)).toEqual([]);
    const plain: WorkspaceValue = { ...workspace, provider: "git", checkedOut: "fresh" };
    expect(rows(plain, true).map((row) => row.branch)).toEqual(["fresh"]);
  });

  test("a checkout on its default branch is not listed, even with commits or edits", () => {
    const plain = (name: string, target: WorkspaceValue["target"]): WorkspaceValue => ({
      ...stackWorkspace([{ ...branch(name, 2), remote: { ref: `origin/${name}`, name } }], 3),
      provider: "git",
      checkedOut: name,
      target,
    });
    const target = { ref: "origin/main", head: "aaa111", behind: 0, base: null, lastFetched: null };
    expect(rows(plain("main", target), true)).toEqual([]);
    // No origin/HEAD: main and master still count as the default.
    expect(rows(plain("master", null), true)).toEqual([]);
    // A target ref with no `/` (such as `"target"` fallback) still treats main/master as default, not `"target"`.
    const fallbackTarget = {
      ref: "target",
      head: "aaa111",
      behind: 0,
      base: null,
      lastFetched: null,
    };
    expect(rows(plain("main", fallbackTarget), true)).toEqual([]);
    expect(rows(plain("target", fallbackTarget), true).map((row) => row.branch)).toEqual([
      "target",
    ]);
    expect(rows(plain("feature", target), true).map((row) => row.branch)).toEqual(["feature"]);
    expect(rows(plain("main", target), false).map((row) => row.branch)).toEqual(["main"]);
  });

  test("Working-tree conflicts mark rows conflicted just like status.ts", () => {
    const workspace: WorkspaceValue = {
      ...stackWorkspace([branch("feat", 1)]),
      conflicted: ["src/a.ts"],
    };
    const listed = rows(workspace, true);
    expect(listed[0]!.line).toBe("Conflicted");
    expect(listed[0]!.chips.some((chip) => chip.id === "conflicted")).toBe(true);
  });
});

describe("mergeChanges reliability", () => {
  const K = key("gh:smsunarto/bb-plugins:smsunarto:feat");
  const S1 = key("gh:smsunarto/bb-plugins:smsunarto:s-top");
  const S2 = key("gh:smsunarto/bb-plugins:smsunarto:s-bot");

  test.each(["open", "merged"] as const)(
    "a new draft supersedes an older %s PR on the same branch",
    (state) => {
      const old = row({ key: K, number: 1, state, hostId: "h", asked: true, author: "former" });
      const current = row({
        key: K,
        number: 2,
        state: "draft",
        author: null,
        asked: false,
        hostId: null,
      });
      for (const sources of [
        [[old], [current]],
        [[current], [old]],
      ]) {
        expect(mergeChanges(sources, "all").order[0]).toMatchObject({
          number: 2,
          state: "draft",
          asked: false,
          author: null,
          hosts: ["h"],
        });
      }
    },
  );

  test("host ordering cannot change which PR supplied its title and checks", () => {
    const pr = { key: K, state: "open" as const, number: 2, sort: 3 };
    const inbox = row({
      ...pr,
      hostId: null,
      title: "Inbox",
      line: "Passed",
      updatedAt: "2026-02-02",
      asked: true,
    });
    const first = row({ ...pr, hostId: "h1", title: "A", line: "Running", updatedAt: null });
    const second = row({ ...pr, hostId: "h2", title: "B", line: "Failed", updatedAt: null });
    const result = mergeChanges([[inbox], [first], [second]], "all");
    expect(result.order[0]).toMatchObject({
      title: "Inbox",
      line: "Passed",
      hosts: ["h1", "h2"],
      asked: true,
    });
    expect(mergeChanges([[inbox], [second], [first]], "all")).toEqual(result);
    expect(mergeChanges([[second], [first], [inbox]], "all")).toEqual(result);
  });

  test("stale closed PR does not hide an active open PR, regardless of source order", () => {
    const closed = row({
      key: K,
      number: 10,
      state: "closed",
      title: "Old attempt",
      line: "Closed",
      sort: 9,
      updatedAt: "2026-01-01T00:00:00Z",
    });
    const open = row({
      key: K,
      number: 20,
      state: "open",
      title: "Active PR",
      line: "Review requested",
      sort: 6,
      updatedAt: "2026-02-01T00:00:00Z",
    });
    const forward = mergeChanges([[closed], [open]], "all");
    const reverse = mergeChanges([[open], [closed]], "all");
    expect(forward.order).toHaveLength(1);
    expect(forward.order[0]).toMatchObject({ number: 20, state: "open", title: "Active PR" });
    expect(reverse).toEqual(forward);
  });

  test("combine is commutative and preserves local conflicted/unpushed alerts and max updatedAt", () => {
    const conflictedChip = {
      id: "conflicted",
      label: "Conflicted",
      tone: "error",
      icon: "cross",
    } as const;
    const unpushedChip = { id: "local", label: "Unpushed", tone: "neutral", icon: null } as const;
    const localRow = row({
      key: K,
      hostId: "h1",
      state: "local",
      line: "Conflicted",
      chips: [conflictedChip, unpushedChip],
      sort: 0,
      updatedAt: "2026-03-02T00:00:00Z",
    });
    const inbox = row({
      key: K,
      number: 42,
      state: "open",
      author: "scott",
      title: "My PR",
      line: "Review requested",
      chips: [{ id: "passed", label: "Passed", tone: "success", icon: "check" }],
      sort: 6,
      updatedAt: "2026-03-01T00:00:00Z",
    });
    const ab = mergeChanges([[localRow], [inbox]], "all");
    const ba = mergeChanges([[inbox], [localRow]], "all");
    expect(ab).toEqual(ba);
    expect(ab.order[0]).toMatchObject({
      number: 42,
      state: "open",
      author: "scott",
      hostId: "h1",
      hosts: ["h1"],
      line: "Conflicted",
      sort: 0,
      updatedAt: "2026-03-02T00:00:00Z",
    });
    expect(ab.order[0]!.chips.map((c) => c.id)).toEqual(["conflicted", "passed", "local"]);
  });

  test("1-row orphan stack left after filtering is unwrapped to a single row", () => {
    const stack = (position: number) => ({ id: "stack-1", position, size: 2 });
    const mergedTop = row({
      key: S1,
      hostId: "h1",
      stack: stack(2),
      number: 1,
      state: "merged",
      sort: 9,
    });
    const activeBot = row({
      key: S2,
      hostId: "h1",
      stack: stack(1),
      number: 2,
      state: "open",
      sort: 3,
    });
    const merged = mergeChanges([[mergedTop, activeBot]], "all");
    expect(merged.shelves).toHaveLength(1);
    const group = merged.shelves[0]!.groups[0]!;
    expect("rows" in group).toBe(false);
    expect("key" in group && group.key).toBe(S2);
  });

  test("forked plain-git worktrees sharing a bottom branch keep distinct StackGroups and unwrap 1-branch forks", () => {
    const mkBranch = (name: string): Branch => ({
      name,
      head: "a".repeat(40),
      remote: null,
      status: "unpushed",
      push: "push",
      ahead: 1,
      behind: 0,
      newUpstream: 0,
      reviewId: null,
      commits: [
        {
          id: "a".repeat(40),
          subject: `feat: ${name}`,
          createdAt: "2026-04-01T00:00:00Z",
          conflicted: false,
        },
      ],
      moreCommits: 0,
      upstreamCommits: [],
    });
    const makeGitWorkspace = (path: string, names: string[]): WorkspaceValue => ({
      provider: "git",
      path,
      commonDir: "/repo/.git",
      checkedOut: names[0]!,
      github: { repo: { owner: "acme", name: "app" }, headOwner: "scott" },
      uncommitted: [],
      moreUncommitted: 0,
      conflicted: [],
      stacks: [{ key: names.at(-1)!, branches: names.map(mkBranch) }],
      target: {
        ref: "origin/main",
        head: "0".repeat(40),
        behind: 0,
        base: null,
        lastFetched: null,
      },
    });

    const mainStack = workspaceRows({
      hostId: "h1",
      workspace: makeGitWorkspace("/wt/main", ["scott/top", "scott/mid", "scott/bot"]),
      forgeOf: () => null,
      listed: true,
    });
    const forkStack = workspaceRows({
      hostId: "h1",
      workspace: makeGitWorkspace("/wt/fork", ["scott/audit", "scott/bot"]),
      forgeOf: () => null,
      listed: true,
    });

    const ab = mergeChanges([mainStack, forkStack], "all");
    const ba = mergeChanges([forkStack, mainStack], "all");
    expect(ab).toEqual(ba);
    expect(ab.shelves).toHaveLength(1);
    const groups = ab.shelves[0]!.groups;
    const stackGroup = groups.find((entry) => "rows" in entry);
    const single = groups.find((entry) => !("rows" in entry));
    expect(stackGroup && "rows" in stackGroup ? stackGroup.rows.map((r) => r.branch) : []).toEqual([
      "scott/top",
      "scott/mid",
      "scott/bot",
    ]);
    expect(single && !("rows" in single) ? single.branch : null).toBe("scott/audit");

    // Equal-size forks on the same host also merge order-independently.
    const forkA = workspaceRows({
      hostId: "h1",
      workspace: makeGitWorkspace("/wt/a", ["scott/a", "scott/bot"]),
      forgeOf: () => null,
      listed: true,
    });
    const forkB = workspaceRows({
      hostId: "h1",
      workspace: makeGitWorkspace("/wt/b", ["scott/b", "scott/bot"]),
      forgeOf: () => null,
      listed: true,
    });
    expect(mergeChanges([forkA, forkB], "all")).toEqual(mergeChanges([forkB, forkA], "all"));
  });
});
