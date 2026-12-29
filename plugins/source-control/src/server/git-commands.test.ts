import { describe, expect, test } from "vitest";
import { madeByCommand } from "./git-commands.ts";

const NOTHING = { branches: [], commits: [], subjects: [] };
const branches = (command: string, output = "") => madeByCommand(command, output).branches;
const subjects = (command: string) => madeByCommand(command, "").subjects;

describe("branches a command made", () => {
  test.each([
    ["git switch -c a"],
    ["git switch -qC a origin/main"],
    ["git switch --create a"],
    ["git checkout -q -B 'a' origin/main"],
    ["git branch a"],
    ["git worktree add -b a ../a origin/main"],
    ["git -C /work/repo -c core.hooksPath=/dev/null switch -c a"],
    ["cd repo && /usr/bin/git switch -c a 2>&1 | tail -2"],
    ["git fetch >/dev/null 2>&1; (cd repo; git switch -c a)"],
    ["git status # it's clean\ngit switch -c \\\n  a"],
    ["cat > notes.md <<-'EOF'\n\tisn't a command\n\tEOF\ngit switch -c a"],
    [`/bin/zsh -lc "git fetch -q && git switch -c 'a'"`],
  ])("%s", (command) => expect(branches(command)).toEqual(["a"]));

  test.each([
    ["git switch a"],
    ["git checkout a -- b.ts"],
    ["git branch"],
    ["git branch -d a"],
    ["git branch --list a"],
    ["git show-branch a"],
    ["git worktree add ../a a"],
    ["echo git switch -c a"],
    [`rg "git switch -c a" docs`],
    ["ls # git switch -c a"],
    ["ls > git switch -c a"],
    ["cat > notes.md <<-EOF\n\tgit switch -c a\n\tEOF"],
    ["git switch a || git switch -c a"],
    ["test -d x || git switch -c a"],
    ["git switch -c a 2>/dev/null; git switch a"],
    ["git switch -c a 2>/dev/null; git checkout -q a"],
  ])("none: %s", (command) => expect(branches(command)).toEqual([]));

  test.each([["git switch a || git switch -c a"], ["git branch a; git switch -c a; git switch a"]])(
    "when git says so: %s",
    (command) => expect(branches(command, "Switched to a new branch 'a'")).toEqual(["a"]),
  );
});

describe("commits a command made", () => {
  test.each([
    [`git commit -qam "One thing" -m "Why."`],
    ["git add -A; git commit --message 'One thing'"],
    ["git commit -m \"$(cat <<'EOF'\nOne thing\n\nWhy it isn't two.\nEOF\n)\" && git push"],
  ])("its subject: %s", (command) => expect(subjects(command)).toEqual(["One thing"]));

  test.each([
    [`git log --grep "One thing"`],
    [`echo "git commit -m 'One thing'"`],
    [`git commit -m ""`],
    ["git commit -m"],
    [`git commit --dry-run -m "One thing"`],
    [`git commit --porcelain -m "One thing"`],
    [`git commit --short -m "One thing"`],
    [`git commit --help -m "One thing"`],
    [`git diff --cached --quiet || git commit -m "One thing"`],
    [`git commit -m "One thing" || true`],
    ["git cherry-pick --abort"],
    ["git revert --quit"],
  ])("none: %s", (command) => expect(madeByCommand(command, "")).toEqual(NOTHING));

  test("its id, as git prints it", () => {
    const output = [
      "\x1b[32m✔ [lint 7654321]\x1b[0m",
      "[13:22:01] checked",
      "[c0ffee1",
      "[c0ffee1]",
      "[main c0ffee1",
      "[main (root-commit) 1a2b3c4] One thing",
      "[detached HEAD 2b3c4d5] [x 9999999] Another",
    ].join("\n");
    expect(madeByCommand("git commit -F m.txt", output).commits).toEqual(["1a2b3c4", "2b3c4d5"]);
    expect(madeByCommand("git revert HEAD || true", output).commits).toHaveLength(2);
    expect(madeByCommand("cat git.log", output).commits).toEqual([]);
  });
});

test("of a command that did not succeed, only what git printed", () => {
  const command = `git switch -c a && git switch -c b && git commit -m "One thing" && bun test`;
  const output = "Switched to a new branch 'a'\n[a 1a2b3c4] One thing\n1 fail";
  expect(madeByCommand(command, output, false)).toEqual({
    branches: ["a"],
    commits: ["1a2b3c4"],
    subjects: [],
  });
  expect(madeByCommand(command, "1 fail", false)).toEqual(NOTHING);
});

test("the longest and oddest text takes milliseconds", () => {
  const fill = (text: string) => text.repeat(Math.ceil(1_000_000 / text.length));
  const nested = `sh -c "${"git commit;".repeat(400)}";`.repeat(10);
  const cases: [string, string][] = [
    ["git commit -m x", fill("\x1b[32mhello\x1b[0m\r")],
    ["git commit -m x", fill("[")],
    ["git commit -m x", fill("[a\n")],
    ["git commit -m x", fill("[a 1a2b3c4] x\n")],
    [fill("git switch -c a; "), fill("x")],
    [Array.from({ length: 5_000 }, (_, at) => `git branch b${at};`).join(""), fill("new branch ")],
    ...[`"`, `\\"`, `"a\\`, `'"`, "$(", "<<a\n", "<<a ", "1>", "#", " #", "a", "-"].map(
      (text): [string, string] => [`git "${fill(text)}`, ""],
    ),
    ...[`"`, `\\"`, `'"`, "<<a\n", "<<a ", "1>", " #", "a"].map((text): [string, string] => [
      `git ${fill(text)}`,
      "",
    ]),
    [nested + `sh -c "cat${"<<a".repeat(50)}\n${"x\na\n".repeat(50)}";`.repeat(100), ""],
    [fill('git; bash -c "'), ""],
  ];
  for (const [command, output] of cases) madeByCommand(command, output);
  const took = cases.map(([command, output]) => {
    const from = performance.now();
    madeByCommand(command, output);
    return performance.now() - from;
  });
  // A few milliseconds each here; far more than that on a busy machine is still far from seconds.
  expect(Math.max(...took)).toBeLessThan(1_000);
});
