import { describe, expect, test } from "vitest";
import { madeByCommand } from "./git-commands.ts";

const branches = (command: string, output = "") => madeByCommand(command, output).branches;
const subjects = (command: string) => madeByCommand(command, "").subjects;

describe("branches a command made", () => {
  test.each([
    ["git switch -c a"],
    ["git switch -qC a origin/main"],
    ["git switch --create=a"],
    ["git switch --orphan a"],
    ["git checkout -ba"],
    ["git checkout -q -B 'a' origin/main"],
    ["git checkout --orphan a"],
    ["git branch a"],
    ["git branch --track a origin/a"],
    ["git branch -f a HEAD~2"],
    ["git branch -m old a 2>/dev/null"],
    ["git branch --move a"],
    ["git worktree add -b a ../a origin/main"],
    ["git worktree add --orphan -b a ../a"],
    ["git -C /work/repo -c core.hooksPath=/dev/null switch -c a"],
    ["cd repo && GIT_TRACE=1 timeout 30 /usr/bin/git switch -c a 2>&1 | tail -2"],
    ["(cd repo; git switch -c a)"],
    ["if true; then git switch -c a; fi"],
    [`/bin/zsh -lc "git fetch -q && git switch -c 'a'"`],
    [`bash -lc 'bash -c "git switch -c a"'`],
  ])("%s", (command) => expect(branches(command)).toEqual(["a"]));

  test.each([
    ["git switch a"],
    ["git checkout a -- b.ts"],
    ["git branch"],
    ["git branch -vv"],
    ["git branch -d a"],
    ["git branch --list a"],
    ["git branch --contains a"],
    ["git branch -u origin/a"],
    ["git branch --set-upstream-to=origin/a a"],
    ["git show-branch a"],
    ["git worktree add ../a a"],
    ["git worktree list"],
    ["echo git switch -c a"],
    [`rg "git switch -c a" docs`],
    ["ls # git switch -c a"],
    ["cat > notes.md <<-EOF\n\tgit switch -c a\n\tEOF"],
    ["git switch a || git switch -c a"],
  ])("none: %s", (command) => expect(branches(command)).toEqual([]));

  test("one of two ways, when git says which", () =>
    expect(branches("git switch a || git switch -c a", "Switched to a new branch 'a'")).toEqual([
      "a",
    ]));
});

describe("commits a command made", () => {
  test.each([
    [`git commit -am "One thing"`],
    [`git commit -m"One thing" -m "Why."`],
    ["git commit --message='One thing'"],
    ["git commit -m \"$(cat <<'EOF'\nOne thing\n\nWhy it isn't two.\nEOF\n)\" && git push"],
    ["git commit -qF - <<'EOF'\nOne thing\n\nWhy.\nEOF"],
    ["cat > /tmp/m <<'EOF'\nOne thing\n\nIt isn't two.\nEOF\ngit commit -q -F /tmp/m"],
  ])("its subject: %s", (command) => expect(subjects(command)).toEqual(["One thing"]));

  test("quotes a shell takes from a message do not matter", () =>
    expect(subjects(`git commit -m "$(cat <<'EOF'\nSay "one two" twice\nEOF\n)" -q`)).toEqual([
      "Say one two twice",
    ]));

  test.each([
    [`git log --grep "One thing"`],
    [`git commit --dry-run -m "One thing"`],
    [`echo "git commit -m 'One thing'"`],
    [`git commit -m ""`],
  ])("none: %s", (command) => expect(subjects(command)).toEqual([]));

  test("its id, as git prints it", () => {
    const output = [
      "\x1b[32m✔ [lint 7654321]\x1b[0m",
      "[13:22:01] checked",
      "[main (root-commit) 1a2b3c4] One thing",
      "[detached HEAD 2b3c4d5] [x 9999999] Another",
    ].join("\n");
    expect(madeByCommand("git commit -F m.txt", output).commits).toEqual(["1a2b3c4", "2b3c4d5"]);
    expect(madeByCommand("git revert HEAD", output).commits).toHaveLength(2);
    expect(madeByCommand("cat git.log", output).commits).toEqual([]);
  });
});

test("of a command that failed, only what git printed", () => {
  const command = `git switch -c a && git switch -c b && git commit -m "One thing" && bun test`;
  const output = "Switched to a new branch 'a'\n[a 1a2b3c4] One thing\n1 fail";
  expect(madeByCommand(command, output, true)).toEqual({
    branches: ["a"],
    commits: ["1a2b3c4"],
    subjects: [],
  });
  expect(madeByCommand(command, "1 fail", true)).toEqual({
    branches: [],
    commits: [],
    subjects: [],
  });
});

test("the longest and oddest text takes milliseconds", () => {
  const mega = 1_000_000;
  const fill = (text: string) => text.repeat(Math.ceil(mega / text.length));
  const cases: [string, string][] = [
    ["git commit -m x", fill("\x1b[32mhello\x1b[0m\r")],
    ["git commit -m x", fill("[")],
    ["git commit -m x", fill("[a\n")],
    [fill("git switch -c "), ""],
    [fill("git switch -c a; "), fill("x")],
    [`git ${fill('"')}`, ""],
    [`git ${fill("$(")}`, ""],
    [`git\n${fill("<<a\n")}`, ""],
    [fill('git; bash -c "'), ""],
    [fill("git commit -m \"$(cat <<'E'\n"), ""],
    [`git branch ${fill("-")}`, ""],
  ];
  for (const [command, output] of cases) madeByCommand(command, output);
  const took = cases.map(([command, output]) => {
    const from = performance.now();
    madeByCommand(command, output);
    return performance.now() - from;
  });
  // A few milliseconds each here; far more than that on a busy machine is still far from seconds.
  expect(Math.max(...took)).toBeLessThan(250);
});
