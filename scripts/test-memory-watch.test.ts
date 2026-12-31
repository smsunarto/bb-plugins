import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  // The nested run is no worker of this one.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")),
  );
  const result = spawnSync(join(root, "node_modules/.bin/vp"), ["test", "run"], {
    cwd: project,
    encoding: "utf8",
    timeout: 60_000,
    env: { ...env, TMPDIR: tmpdir(), BB_TEST_MEMORY_GB: limitGb },
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

/** Far over the 1 GB limit, yet harmless to the machine if the limit ever stops working. */
const runaway = `const all = [];
while (all.length < 128) all.push(Buffer.alloc(2 ** 25, 1));
throw new Error("Nothing stopped this at 4 GB.");`;

test("a run over its limit loses the worker at fault, and the other files finish", () => {
  const { status, output } = run({ "runaway.test.js": runaway, "fine.test.js": "" }, "1");

  expect(status, output).toBe(1);
  expect(output).toMatch(/over its limit of 1 GB/);
  expect(output).toContain("BB_TEST_MEMORY_GB=2 vp test run <file>");
  expect(output).toMatch(/Worker exited unexpectedly .*runaway\.test\.js/);
  expect(output).toMatch(/Test Files .*1 passed/);
});

test("memory of a process that a test starts counts, and that process stops too", () => {
  const marker = `runaway-${process.pid}`;
  const script = JSON.stringify(`${runaway} // ${marker}`);
  const { status, output } = run(
    { "child.test.js": `spawnSync(process.execPath, ["-e", ${script}]);` },
    "1",
  );

  expect(status, output).toBe(1);
  expect(output).toMatch(/Worker exited unexpectedly .*child\.test\.js/);
  const { stdout } = spawnSync("ps", ["-axo", "command="], { encoding: "utf8" });
  expect(stdout).not.toContain(marker);
});

test("a limit that is no number stops the run", () => {
  const { status, output } = run({ "fine.test.js": "" }, "8GB");
  expect(status).not.toBe(0);
  expect(output).toContain("BB_TEST_MEMORY_GB must be a number of gigabytes");
});
