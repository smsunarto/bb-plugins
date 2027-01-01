import { describe, expect, test } from "vite-plus/test";
import { madeByCommand } from "./git-commands.ts";
import { DID_NOTHING, withEvents } from "./thread-did.ts";

const NOTHING = { branches: [], commits: [] };
const branches = (command: string, output: string) => madeByCommand(command, output).branches;

// Outputs are what git 2.56 printed in a scratch repository, with the names changed.
// The words of git before 2.35 for tracking, `Branch 'a' set up …`, are from its source.
describe("branches git said were made", () => {
  test.each([
    ["git switch -c a", "Switched to a new branch 'a'"],
    ["git switch a || git switch -c a", "Switched to a new branch 'a'"],
    [
      "git checkout -b a origin/main && bun test",
      "Switched to a new branch 'a'\nbranch 'a' set up to track 'origin/main'.\n1 fail",
    ],
    [
      "git worktree add -b a ../a",
      "Preparing worktree (new branch 'a')\nHEAD is now at 1d37fc7 Initial commit",
    ],
    [
      "git worktree add -b a ../a origin/main 2>&1 | tail -2",
      "branch 'a' set up to track 'origin/main'.\nHEAD is now at 1d37fc7 Initial commit",
    ],
    [
      "git push -u origin a",
      "To github.com:owner/repo.git\n * [new branch]      a -> a\nbranch 'a' set up to track 'origin/a'.",
    ],
    [
      "git checkout -b a origin/main 2>&1 | head -1",
      "Branch 'a' set up to track remote branch 'main' from 'origin'.",
    ],
    [`/bin/zsh -lc 'cd ~/repo&&(git switch -c a)'`, "Switched to a new branch 'a'"],
    ["/usr/bin/git switch -c a", "Switched to a new branch 'a'"],
    ["git push origin HEAD:a", "To github.com:owner/repo.git\n * [new branch]      HEAD -> a"],
  ])("%s", (command, output) => expect(new Set(branches(command, output))).toEqual(new Set(["a"])));

  test.each([
    ["git switch a", "Switched to branch 'a'"],
    ["git checkout -B a", "Reset branch 'a'\nYour branch is up to date with 'origin/main'."],
    ["git switch -C a", "Switched to and reset branch 'a'"],
    ["git switch -c a", "fatal: a branch named 'a' already exists"],
    ["git fetch", "From github.com:owner/repo\n * [new branch]      a         -> origin/a"],
    [
      "git fetch origin scott/feature-long:scott/feature-long",
      "From github.com:owner/repo\n * [new branch]      scott/feature-long -> scott/feature-long",
    ],
    [
      "git push origin 0dbd226:refs/heads/a",
      "To github.com:owner/repo.git\n * [new branch]      0dbd226 -> a",
    ],
    ["git push origin b:a", "To github.com:owner/repo.git\n * [new branch]      b -> a"],
    [
      "git push -u origin a",
      "To github.com:owner/repo.git\n   1d37fc7..0dbd226  a -> a\nbranch 'a' set up to track 'origin/a'.",
    ],
    [
      "git fetch origin scott/other:scott/other 2>&1 | tail -1",
      " * [new branch]      scott/other -> scott/other",
    ],
    ["cat switch.log", "Switched to a new branch 'a'"],
    ["cat git.log", "Switched to a new branch 'scott/other'"],
  ])("none: %s", (command, output) => expect(branches(command, output)).toEqual([]));

  test("a push after a fetch, and one whose first line was cut off", () => {
    const pushed = " * [new branch]      a -> a";
    const fetched = "From github.com:owner/repo\n * [new branch]      scott/other -> scott/other";
    const both = `${fetched}\nTo github.com:owner/repo.git\n${pushed}`;
    expect(branches("git fetch origin; git push", both)).toEqual(["a"]);
    expect(branches("git push 2>&1 | tail -1", pushed)).toEqual(["a"]);
  });

  test("a push in the background, read later by a command that does not say so", () => {
    const pushed = "To github.com:owner/repo.git\n * [new branch]      HEAD -> a";
    expect(branches("git ls-remote origin a; tail -5 out.log", pushed)).toEqual(["a"]);
    expect(branches("tail -5 out.log", pushed)).toEqual([]);
  });

  test.each([
    ["git switch a", "Switched to a new branch 'a'\nbranch 'a' set up to track 'origin/a'."],
    [
      "git switch scott/other",
      "Branch 'scott/other' set up to track remote branch 'scott/other' from 'origin'.\nSwitched to a new branch 'scott/other'",
    ],
    [
      "git worktree add ../a a",
      "Preparing worktree (new branch 'a')\nbranch 'a' set up to track 'origin/a'.\nHEAD is now at 1d37fc7 Initial commit",
    ],
  ])("none for someone else's, first got from the remote: %s", (command, output) =>
    expect(branches(command, output)).toEqual([]),
  );
});

describe("commits git said it made", () => {
  test.each([
    [`git commit -am "One thing"`, "[a 0dbd226] One thing\n 1 file changed, 1 insertion(+)"],
    ["git commit -F m.txt && false", "[main (root-commit) 0dbd226] One thing"],
    [
      "git revert --no-edit HEAD",
      `[detached HEAD 0dbd226] Revert "b"\n Date: Mon Dec 28 17:38:07 2026 -0800`,
    ],
  ])("%s", (command, output) =>
    expect(madeByCommand(command, output)).toEqual({ branches: [], commits: ["0dbd226"] }),
  );

  test.each([
    ["cat git.log", "[main 0dbd226] One thing"],
    ["cat git-commit.log", "[scott/other c0ffee1] Other work"],
    [`git show --after="9 am"`, "[scott/other c0ffee1] Other work"],
    ["git merge scott/other", "[scott/other c0ffee1] Other work"],
    ["git commit", "[ 46%\rdone 0dbd226]\n[ 46%\u2028done 0dbd226]\n[ 46%\u2029done 0dbd226]"],
    ["git commit", "\x1b[32m✔ [lint 0dbd226]\x1b[0m\n[13:22:01] checked\n[0dbd226]\n[main 0dbd226"],
  ])("none: %s", (command, output) => expect(madeByCommand(command, output)).toEqual(NOTHING));
});

test("a noisy command leaves what the thread did before", () => {
  const ran = (command: string, aggregatedOutput: string) => ({
    type: "item/completed",
    data: { item: { type: "commandExecution", status: "completed", command, aggregatedOutput } },
  });
  const id = (at: number) => at.toString(16).padStart(7, "0");
  const noise = Array.from({ length: 10_000 }, (_, at) => `[a ${id(at)}]`).join("\n");
  const log = [ran("git commit", "[a c0ffee1] One thing"), ran("git commit", `${noise}\n${noise}`)];
  const { commits } = withEvents(DID_NOTHING, log, "/repo");
  expect(commits).toEqual(["c0ffee1", ...Array.from({ length: 50 }, (_, at) => id(9_950 + at))]);
  const pushes = noise.replace(/^\[a (\w+)\]$/gm, " * [new branch] $1 -> $1");
  expect(branches("git push", pushes)).toHaveLength(50);
});

const CLEAN = "On branch main\nYour branch is up to date with 'origin/main'.\n\n";
test.each([
  ["git branch scott/other --list", "  scott/other"],
  ["git branch scott/other -vv", "fatal: a branch named 'scott/other' already exists"],
  [
    "git switch -c scott/other --help",
    "usage: git switch [<options>] [<branch>]\n\n    -c, --[no-]create <branch>\n                          create and switch to a new branch",
  ],
  [`git commit --null -m "Other"`, " M a.ts\0"],
  [`git commit -az -m "Other"`, "M  a.ts\0"],
  ["git cherry-pick --abort", ""],
  [
    "git commit --dry-run",
    `${CLEAN}Changes not staged for commit:\n\tmodified:   a.ts\n\nno changes added to commit (use "git add" and/or "git commit -a")`,
  ],
  [
    `git commit -m "Other"; git status`,
    `${CLEAN}nothing to commit, working tree clean\n`.repeat(2),
  ],
  ["if false; then git switch -c scott/other; fi", ""],
  [`git commit -qm "$(cat <<'EOF'\nNote: "x; git switch -c scott/other ; y"\nEOF\n)"`, ""],
])("a command that did neither: %s", (command, output) =>
  expect(madeByCommand(command, output)).toEqual(NOTHING),
);

test("the longest and oddest output takes milliseconds", () => {
  const fill = (text: string) => text.repeat(Math.ceil(2_000_000 / text.length));
  const lines = [
    "[",
    "[a\n",
    "[a 1a2b3c4] x\n",
    " * [new branch] ",
    " * [new branch] a -> b\n",
    "From x\n",
    "[\r",
    "[\u2028",
  ];
  const quoted = [
    "branch '",
    "branch 'a' set up to track 'b\n",
    "Switched to a new branch '\n",
    "branch 'a\r",
  ];
  const took = [...lines, ...quoted, " ", "\n", "\x1b[32mhello\x1b[0m\r"].map((text) => {
    const output = fill(text);
    const from = performance.now();
    madeByCommand("git commit && git push", output);
    return performance.now() - from;
  });
  // A few milliseconds each here; far more than that on a busy machine is still far from seconds.
  expect(Math.max(...took)).toBeLessThan(1_000);
});

test("PR identity comes from completed writes, never views, review, comments or a dry run", () => {
  const url = "https://github.com/Acme/Web/pull/9";
  const ran = (command: string, aggregatedOutput = url, status = "completed") => ({
    type: "item/completed",
    data: { item: { type: "commandExecution", command, aggregatedOutput, status } },
  });
  const push = "To git@github.com:ACME/Web.git\n   a123456..b123456  HEAD -> Feature/Test";
  const review = withEvents(
    DID_NOTHING,
    [
      ran("gh pr view 9"),
      ran("gh pr comment 9"),
      ran("gh pr review 9"),
      ran("echo " + url),
      ran("git push --dry-run", push),
      ran("gh pr create", url, "failed"),
    ],
    "/repo",
  );
  expect(review.publications).toEqual([]);
  expect(
    withEvents(review, [ran("gh pr edit 9"), ran("git push", push)], "/repo").publications,
  ).toEqual(["acme/web#9", "gh:acme/web:acme:Feature/Test:b123456"]);
});

test("a chained first push and gh creation can include progress and warnings", () => {
  const printed =
    "To github.com:acme/web.git\n * [new branch]      HEAD -> feature\nCreating pull request for feature into main\nhttps://github.com/Acme/web/pull/12\nWarning: checks pending";
  const event = (command: string) => ({
    type: "item/completed",
    data: {
      item: { type: "commandExecution", status: "completed", command, aggregatedOutput: printed },
    },
  });
  expect(
    withEvents(DID_NOTHING, [event("git push -u origin feature && gh pr create --fill")], "/repo")
      .publications,
  ).toEqual(["acme/web#12"]);
  expect(
    withEvents(DID_NOTHING, [event("gh pr create --fill && gh pr view 12")], "/repo").publications,
  ).toEqual([]);
});
