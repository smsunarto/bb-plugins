import { expect, test } from "vite-plus/test";
import { sandbox } from "./git-eval/world.ts";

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
