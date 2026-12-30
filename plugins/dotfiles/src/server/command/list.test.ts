import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { createFakeContext } from "../fake-context.ts";
import { cleanRepo } from "../fake-git.ts";
import { list } from "./list.ts";

const noArgs = { options: {}, positionals: {}, passthrough: [], help: "" };

test("list prints grouped files with bracketed flag suffixes", async () => {
  const result = await list(
    createFakeContext({
      inspect: async (target) =>
        cleanRepo(target, {
          entries: [{ status: "M", path: ".dotfiles/mcp.json" }],
          missingPaths: ["mise.linux.toml"],
        }),
    }),
  ).run(noArgs, {});
  assert.equal(result.exitCode, 0);
  const stdout = result.stdout ?? "";
  assert.match(stdout, /^# Agent config$/m);
  assert.match(stdout, /^\s+\.dotfiles\/mcp\.json\s+\[dirty, renders\]$/m);
  assert.match(stdout, /^\s+mise\.linux\.toml\s+\[MISSING\]$/m);
  assert.match(stdout, /^# Settings overlays$/m);
});
