import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { createFakeContext } from "../fake-context.ts";
import { cleanRepo } from "../fake-git.ts";
import { status } from "./status.ts";

const noArgs = { options: {}, positionals: {}, passthrough: [], help: "" };

test("status prints the branch and two-column entries", async () => {
  const result = await status(
    createFakeContext({
      inspect: async (target) =>
        cleanRepo(target, {
          branch: "feature",
          entries: [
            { status: "M", path: ".dotfiles/mcp.json" },
            { status: "??", path: ".dotfiles/new.txt" },
          ],
        }),
    }),
  ).run(noArgs, {});
  assert.deepEqual(result, {
    exitCode: 0,
    stdout: "branch: feature\nM  .dotfiles/mcp.json\n?? .dotfiles/new.txt",
    stderr: "host: linux-builder · repo: /dotfiles\n",
  });
});

test("status prints clean when there are no entries", async () => {
  const result = await status(createFakeContext()).run(noArgs, {});
  assert.deepEqual(result, {
    exitCode: 0,
    stdout: "branch: main\nclean",
    stderr: "host: linux-builder · repo: /dotfiles\n",
  });
});

test("status fails instead of printing clean when git status failed", async () => {
  const result = await status(
    createFakeContext({
      inspect: async (target) => cleanRepo(target, { branch: null }),
    }),
  ).run(noArgs, {});
  assert.deepEqual(result, {
    exitCode: 1,
    stdout: "",
    stderr: "git status failed in the dotfiles checkout.\nhost: linux-builder · repo: /dotfiles\n",
  });
});
