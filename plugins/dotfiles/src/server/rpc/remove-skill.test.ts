import { test } from "vite-plus/test";
import assert from "node:assert/strict";
import { createFakeContext } from "../fake-context.ts";
import { cleanRepo } from "../fake-git.ts";
import type { ResolvedRepo } from "../git.ts";
import { removeSkill } from "./remove-skill.ts";

test("makes stale skill removal an expected outcome", async () => {
  const missing = createFakeContext();
  assert.deepEqual(await removeSkill(missing, { name: "example" }), {
    outcome: "not-found",
  });

  const removed: string[] = [];
  const existing = createFakeContext({
    resolve: async (target) =>
      cleanRepo(target, {
        skills: [{ path: ".dotfiles/.agents/skills/example/SKILL.md", title: "example" }],
      }),
    removeSkill: async (repo: ResolvedRepo, name: string) => {
      removed.push(`${repo.hostId} ${name}`);
      return { exitCode: 0, output: "removed" };
    },
  });
  assert.deepEqual(await removeSkill(existing, { hostId: "host_mac", name: "example" }), {
    outcome: "completed",
    exitCode: 0,
    output: "removed",
  });
  assert.deepEqual(removed, ["host_mac example"]);
  await assert.rejects(
    async () => removeSkill(existing, { name: "../example" }),
    /invalid skill name/,
  );
});
