import { test } from "vite-plus/test";
import assert from "node:assert/strict";

import { createFakeContext } from "../fake-context.ts";
import { render } from "./render.ts";

const noArgs = { options: {}, positionals: {}, passthrough: [], help: "" };

test("render runs the render task and passes the result through", async () => {
  const ctx = createFakeContext({
    run: async () => ({ exitCode: 3, output: "rendered 2 files" }),
  });
  const result = await render(ctx).run(noArgs, {});
  assert.deepEqual(result, {
    exitCode: 3,
    stdout: "rendered 2 files",
    stderr: "host: linux-builder · repo: /dotfiles\n",
  });
  assert.deepEqual(
    ctx.git.run.mock.calls.map(([target, command]) => [target.hostId, command]),
    [["host_server", "mise run render"]],
  );
});
