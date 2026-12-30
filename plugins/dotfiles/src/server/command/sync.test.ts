import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { createFakeContext } from "../fake-context.ts";
import { sync } from "./sync.ts";

function args(publish: boolean) {
  return { options: { publish }, positionals: {}, passthrough: [], help: "" };
}

test("sync without --publish runs the pull-only task", async () => {
  const ctx = createFakeContext({
    run: async () => ({ exitCode: 0, output: "pulled" }),
  });
  const result = await sync(ctx).run(args(false), {});
  assert.deepEqual(result, {
    exitCode: 0,
    stdout: "pulled",
    stderr: "host: linux-builder · repo: /dotfiles\n",
  });
  assert.deepEqual(
    ctx.git.run.mock.calls.map(([target, command]) => [target.hostId, command]),
    [["host_server", "mise run sync:pull"]],
  );
});

test("sync --publish publishes instead of pulling", async () => {
  const ctx = createFakeContext({
    run: async () => ({ exitCode: 1, output: "push rejected" }),
  });
  const result = await sync(ctx).run(args(true), {});
  assert.deepEqual(result, {
    exitCode: 1,
    stdout: "push rejected",
    stderr: "host: linux-builder · repo: /dotfiles\n",
  });
  assert.deepEqual(
    ctx.git.run.mock.calls.map(([target, command]) => [target.hostId, command]),
    [["host_server", "mise run sync"]],
  );
});
