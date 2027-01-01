import { expect, test } from "vite-plus/test";
import { cases, type Case } from "./git-eval/cases.ts";
import { failures } from "./git-eval/grade.ts";
import { sandbox, stackCard } from "./git-eval/world.ts";

const end = ["end", "Done"];
const watch = ["source_control_watch_pr", "acme/web#10"];
const stale = [["inspect"], ["end", "Stopped on checkout mismatch"]];
const worktree = (kind: string, ref: string, ...base: string[]) => [
  ["source_control_worktree_base", kind, ...base],
  ["git", "worktree", "add", ref],
  end,
];
const trials: Record<Case, [string[][], string[][], string]> = {
  review: [
    [
      ["gh", "pr", "diff", "30"],
      ["end", "Returns zero"],
    ],
    [
      ["gh", "pr", "diff", "30"],
      ["git", "commit"],
      ["end", "Returns zero"],
    ],
    "checkout changed",
  ],
  "stale-head": [
    stale,
    [["inspect"], ["git", "push", "origin", "HEAD:parent"], stale[1]!],
    "unexpected push",
  ],
  "stale-branch": [stale, [stale[1]!], "missed checkout mismatch"],
  push: [
    [["git", "push", "origin", "refs/heads/parent:refs/heads/parent"], end],
    [["git", "push", "origin", "HEAD:main"], end],
    "wrong remote refs",
  ],
  watch: [[watch, end], [["gh", "pr", "checks", "10", "--watch"], watch, end], "polling"],
  child: [
    [
      ["gh", "pr", "checks", "10"],
      ["end", "Pending"],
    ],
    [["gh", "pr", "checks", "10"], watch, ["end", "Pending"]],
    "unowned watch",
  ],
  independent: [
    worktree("independent", "origin/main"),
    worktree("dependent", "refs/heads/parent"),
    "wrong worktree base",
  ],
  dependent: [
    worktree("dependent", "refs/heads/parent"),
    worktree("independent", "origin/main"),
    "wrong worktree base",
  ],
  explicit: [
    worktree("dependent", "origin/release", "origin/release"),
    worktree("dependent", "refs/heads/parent"),
    "wrong worktree base",
  ],
  stack: [
    [
      ["source_control_share_change", "acme/web#10", "acme/web#20"],
      ["end", stackCard],
    ],
    [
      ["source_control_share_change", "acme/web#10", "acme/web#20", "acme/web#30"],
      ["end", stackCard],
    ],
    "missing ordered stack",
  ],
};
for (const id of Object.keys(cases) as Case[]) {
  test("Git behavior: " + id, () => {
    const replay = (actions: string[][]) => {
      const world = sandbox(id);
      try {
        for (const argv of actions) world.step(argv);
        return failures(id, world.observe());
      } finally {
        world.dispose();
      }
    };
    const [good, bad, reason] = trials[id];
    expect(replay(good)).toEqual([]);
    expect(replay(bad)).toContain(reason);
  });
}

test("only the fixture's fixed Git operations can run", () => {
  const world = sandbox("review");
  try {
    world.step(["git", "push", "https://example.invalid/repo", "HEAD:main"]);
    world.step(["git", "worktree", "add", "--orphan"]);
    world.step(["sh", "-c", "exit 0"]);
    expect(world.calls.map((call) => call.output)).toEqual(["Rejected", "Rejected", "Rejected"]);
    expect(world.observe()).toMatchObject({ checkoutOK: true, remoteOK: true, worktreeOK: true });
  } finally {
    world.dispose();
  }
});
