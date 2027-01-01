import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, expect, test } from "vite-plus/test";

const root = resolve(import.meta.dirname, "..");
const config = pathToFileURL(join(root, "vite.package.config.ts")).href;
let project: string | undefined;
afterEach(() => {
  if (project) rmSync(project, { recursive: true, force: true });
});

/** Runs `files` as a project of their own, under the repository's shared test settings. */
function run(files: Record<string, string>, limitGb: string) {
  project = mkdtempSync(join(root, "node_modules", ".test-memory-"));
  mkdirSync(join(project, "test"));
  writeFileSync(
    join(project, "vite.config.mjs"),
    `import { tests } from ${JSON.stringify(config)};\nexport default { test: tests };\n`,
  );
  for (const [name, body] of Object.entries(files))
    writeFileSync(
      join(project, "test", name),
      `import { spawnSync } from "node:child_process";
import { test } from "vite-plus/test";
test("it", () => { ${body} });
`,
    );
  // The nested run is no worker of this one, and claims a temp folder of its own.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) => !name.startsWith("VITEST") && name !== "BB_TEST_TMP_ROOT",
    ),
  );
  const result = spawnSync(join(root, "node_modules/.bin/vp"), ["test", "run"], {
    cwd: project,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...env, TMPDIR: project, BB_TEST_MEMORY_GB: limitGb },
  });
  return { status: result.status, output: result.stdout + result.stderr, dir: project };
}

/** Far over the 0.6 GB limit, yet harmless to the machine if the limit ever stops working. */
const runaway = `const all = [];
while (all.length < 128) all.push(Buffer.alloc(2 ** 25, 1));
throw new Error("Nothing stopped this at 4 GB.");`;

test("a run over its limit loses the worker at fault, and the other files finish", () => {
  const { status, output } = run({ "runaway.test.js": runaway, "fine.test.js": "" }, "0.6");

  expect(status, output).toBe(1);
  expect(output).toMatch(/over its limit of 0.6 GB/);
  expect(output).toContain("BB_TEST_MEMORY_GB=1.2 vp test run <file>");
  expect(output).toMatch(/Worker exited unexpectedly .*runaway\.test\.js/);
  expect(output).toMatch(/Test Files .*1 passed/);
});
