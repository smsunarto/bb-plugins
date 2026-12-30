import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vite-plus/test";
import { owners } from "./test-projects";
import { readWorkspaces } from "./workspace-dependencies";

test("Vite Task resolves every plugin bundle through the UI link and every check from its workspace", () => {
  const { tasks } = JSON.parse(
    execFileSync(resolve("node_modules/.bin/vp"), ["run", "--json"], { encoding: "utf8" }),
  );
  const workspaces = readWorkspaces(process.cwd());
  const bundles = Object.keys(tasks)
    .filter((name) => name.endsWith("#bundle"))
    .sort();
  expect(bundles).toEqual(
    workspaces
      .filter((w) => w.dir.startsWith("plugins/"))
      .map((w) => w.dir + "#bundle")
      .sort(),
  );
  for (const name of bundles) {
    expect(tasks[name].dependsOn).toContain("link-ui");
    expect(tasks[name].command).toBe("bb plugin build .");
  }
  for (const workspace of workspaces) {
    for (const script of ["test", "typecheck", "build"]) {
      if (script in workspace.scripts)
        expect(tasks[workspace.dir + "#" + script].command).toBe(workspace.scripts[script]);
    }
  }
});

test("shared libraries have public source entry points and never ship build output", () => {
  for (const { dir } of readWorkspaces(process.cwd()).filter((w) =>
    w.dir.startsWith("packages/"),
  )) {
    const pkg = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8"));
    expect(pkg.private, dir).toBe(true);
    expect(pkg.type, dir).toBe("module");
    expect(pkg.scripts?.build, dir).toBeUndefined();
    if (pkg.name === "@bb-plugins/ui") expect(Object.hasOwn(pkg.exports, ".")).toBe(false);
    for (const path of Object.values(pkg.exports)) {
      expect(path, dir).toMatch(/^\.\/src\//);
      expect(path, dir).not.toMatch(/\/index\.tsx?$/);
    }
  }
});

test("the workspace catalog pins shared dependencies while peer ranges stay local", () => {
  const root = JSON.parse(readFileSync("package.json", "utf8"));
  const pins: Record<string, string> = root.catalog;
  const local = new Map<string, string>();
  for (const dir of [".", ...readWorkspaces(process.cwd()).map((w) => w.dir)]) {
    const manifest = JSON.parse(readFileSync(resolve(dir, "package.json"), "utf8"));
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const deps: Record<string, string> = manifest[field] ?? {};
      for (const [name, spec] of Object.entries(deps)) {
        const source = `${dir}/package.json ${field}.${name}`;
        if (Object.hasOwn(pins, name) || spec === "catalog:") {
          expect(spec, source).toBe("catalog:");
          expect(pins[name], source).toMatch(/^\d+\.\d+\.\d+(?:-.*)?$/);
        } else if (!spec.startsWith("workspace:")) {
          // The two editors depend on different major releases of Tiptap.
          const key = `${name}@${spec}`;
          expect(
            local.get(key),
            `${source} repeats ${key}. Move it to the root catalog.`,
          ).toBeUndefined();
          local.set(key, source);
        }
      }
    }
  }
});

test("exact test paths load only their owners, while partial filters keep discovery", () => {
  const root = process.cwd();
  const exact = [
    "scripts/workspace-tasks.test.ts:9",
    resolve("plugins/source-control/src/package.test.ts"),
    "packages/instructions/src/instructions.test.ts",
  ];
  expect(owners(root, exact)).toEqual(
    new Set([
      "repository",
      "plugins/source-control/vite.config.ts",
      "packages/instructions/vite.config.ts",
    ]),
  );
  for (const filters of [
    [],
    ["plugins/source-control"],
    ["package.test.ts"],
    [...exact, "missing.test.ts"],
  ]) {
    expect(owners(root, filters)).toBeUndefined();
  }
});
