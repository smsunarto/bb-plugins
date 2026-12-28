import { test, expect } from "bun:test";
import { join } from "node:path";

// Only "run" can invoke a provider. CI exercises the offline grader.
test("Captain behavior scenarios accept the reference and reject a near miss", async () => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "captain-eval.ts"), "check"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  expect(code, stdout + "\n" + stderr).toBe(0);
}, 180_000);
