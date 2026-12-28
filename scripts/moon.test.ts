import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { z } from "zod";
import { checkBuild } from "./moon-build";
import { readWorkspaces } from "./workspace-dependencies";

// Exercise Moon's resolved graph, including inherited tasks and glob expansion.
const input = z.union([
  z.string(),
  z.object({ file: z.string() }).transform(({ file }) => file),
  z.object({ glob: z.string() }).transform(({ glob }) => glob),
]);
const task = z.object({
  target: z.string(),
  args: z.array(z.string()).default([]),
  deps: z.array(z.object({ target: z.string(), cacheStrategy: z.string() })).default([]),
  inputs: input.array().default([]),
});
const tasks = task
  .array()
  .parse(JSON.parse(execFileSync("bun", ["run", "moon", "tasks", "--json"], { encoding: "utf8" })));

test("Moon includes every workspace build, typecheck and test with a corresponding script", () => {
  const workspaces = readWorkspaces(process.cwd());
  for (const name of ["build", "typecheck", "test"]) {
    const expected = workspaces
      .filter((workspace) => name in workspace.scripts)
      .map((workspace) => `${basename(workspace.dir)}:${name}`);
    const actual = tasks
      .map(({ target }) => target)
      .filter((target) => !target.startsWith("root:") && target.endsWith(`:${name}`));
    expect(actual.sort()).toEqual(expected.sort());
  }
});

test("workspace checks hash every dependency used for pre-push selection", () => {
  const workspaces = readWorkspaces(process.cwd());
  const ids = new Map(workspaces.map(({ name, dir }) => [name, basename(dir)]));
  for (const workspace of workspaces) {
    const expected = [...workspace.deps, ...(workspace.testDeps ?? [])]
      .map((name) => `${ids.get(name)}:sources`)
      .sort();
    for (const script of ["test", "typecheck"]) {
      if (!(script in workspace.scripts)) continue;
      const target = `${basename(workspace.dir)}:${script}`;
      const deps = tasks.find((task) => task.target === target)?.deps;
      const hashes = deps?.filter((dep) => dep.cacheStrategy === "hash").map((dep) => dep.target);
      expect(hashes?.filter((dep) => dep.endsWith(":sources")).sort(), target).toEqual(expected);
    }
  }
});

test("root:test runs every repository test once and each suite watches its tests", () => {
  const suite = tasks.find(({ target }) => target === "root:test");
  const entries = new Set(suite?.deps.map(({ target }) => target));
  const files: string[] = [];
  for (const { target, args, inputs } of tasks) {
    if (!entries.has(target)) continue;
    for (const file of args.filter((arg) => arg.endsWith(".test.ts"))) {
      files.push(file);
      // A negative glob can remove even an explicitly named test from the hash.
      const matches = inputs.filter((path) => new Bun.Glob(path.replace(/^!/, "")).match(file));
      expect(matches, `${target} must hash ${file}`).not.toHaveLength(0);
      expect(
        matches.filter((path) => path.startsWith("!")),
        file,
      ).toEqual([]);
    }
  }
  expect(files.sort()).toEqual([...new Bun.Glob("scripts/*.test.ts").scanSync()].sort());
});

test("a direct BB rebuild with the same output paths invalidates only the Moon receipt", () => {
  const dir = mkdtempSync(join(tmpdir(), "moon-build-"));
  const file = join(dir, "dist/chunks/view.js");
  const receipt = join(dir, "node_modules/.cache/moon-dist.sha256");
  checkBuild(dir, "verify");
  mkdirSync(join(dir, "dist/chunks"), { recursive: true });
  writeFileSync(file, "before");
  checkBuild(dir, "record");
  checkBuild(dir, "verify");
  expect(existsSync(receipt)).toBe(true);
  writeFileSync(file, "edited");
  checkBuild(dir, "verify");
  expect(existsSync(receipt)).toBe(false);
  expect(readFileSync(file, "utf8")).toBe("edited");
});
