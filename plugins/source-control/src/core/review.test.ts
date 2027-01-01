import { describe, expect, test } from "vite-plus/test";
import { makeBranch, makeChangeRow, makeWorkspace } from "../../test/builders.ts";
import type { ChangeKey } from "./ids.ts";
import { mergeChanges, type ChangeRow, workspaceRows } from "./review.ts";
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

  test("shelves by repository, closest to shipping first; a stack keeps bottom last", () => {
    const merged = mergeChanges([host, inbox], "all");
    expect(merged.shelves.map((shelf) => shelf.repo)).toEqual(["acme/api", "smsunarto/bb-plugins"]);
    const shelf = merged.shelves[1]!;
    expect(
      shelf.groups.map((group) => ("rows" in group ? group.rows.map((r) => r.key) : group.key)),
    ).toEqual([C, [A, B]]);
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

  test("an empty branch stays listed only while it holds uncommitted work of its own", () => {
    const workspace = stackWorkspace([branch("fresh", 0)], 1);
    // A checkout with no current branch has no owner for edits.
    expect(rows(workspace, true)).toEqual([]);
    const plain: WorkspaceValue = { ...workspace, provider: "git", checkedOut: "fresh" };
    expect(rows(plain, true).map((row) => row.branch)).toEqual(["fresh"]);
  });
});

describe("mergeChanges reliability", () => {
  const K = key("gh:smsunarto/bb-plugins:smsunarto:feat");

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
