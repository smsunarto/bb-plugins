import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "vite-plus/test";
import { join } from "node:path";

// Only "run" can invoke a provider. CI exercises the offline grader.
test("Captain behavior scenarios accept the reference and reject a near miss", async () => {
  await promisify(execFile)("bun", [join(import.meta.dirname, "captain-eval.ts"), "check"], {
    timeout: 170_000,
  });
}, 180_000);
