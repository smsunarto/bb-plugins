import { cleanRepo, serverTarget } from "../fake-git.ts";
import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { createFakeContext } from "../fake-context.ts";
import { runTask } from "./run-task.ts";

test("guarded apply runs the same target it validated even if settings change", async () => {
  let configured = "/first";
  const ctx = createFakeContext({
    target: async () => ({ state: "connected", ...serverTarget, repoPath: configured }),
    resolve: async (target) => {
      configured = "/second";
      return cleanRepo(target, { repoPath: "/first" });
    },
  });
  await runTask(ctx, { task: "render", expectedRepoPath: "/first" });
  assert.equal(ctx.git.target.mock.calls.length, 1);
  assert.equal(ctx.git.run.mock.calls[0]?.[0].repoPath, "/first");
});
