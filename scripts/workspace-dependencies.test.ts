import { globSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript6";

import { expect, test } from "vite-plus/test";
import { affected, readWorkspaces } from "./workspace-dependencies";
import { touchedPluginDirs } from "./test-instance";

const graph = readWorkspaces(process.cwd());
test("Captain integration imports participate in checks but not runtime reloads", () => {
  const paths = ["plugins/kitchen-sink/src/app/header-bar/status-bar.tsx"];
  expect(affected(paths, graph)).toContain("@smsunarto/bb-plugin-captain");
  expect(touchedPluginDirs(paths, graph)).not.toContain("plugins/captain");
});

test("reloads select shared package runtime consumers", () => {
  expect(touchedPluginDirs(["packages/video-player/src/index.ts"], graph)).toEqual(
    new Set(["plugins/genui"]),
  );
});

test("unknown paths and graph changes fall back to all", () => {
  for (const path of [
    "*",
    "bun.lock",
    "plugins/missing/a.ts",
    "packages/ui/package.json",
    "scripts/workspace-dependencies.ts",
  ]) {
    expect(affected([path], graph)).toBe("all");
    expect(touchedPluginDirs([path], graph)).toEqual(new Set(["*"]));
  }
});

test("test support does not propagate into runtime reloads", () => {
  const paths = ["packages/testing/src/index.ts"];
  expect(touchedPluginDirs(paths, graph)).toEqual(new Set());
  expect(affected(paths, graph)).toContain("@smsunarto/bb-plugin-captain");
});

// Discovery is a CI check, never part of test-instance bootstrap or no-op sync.
test("literal cross-workspace imports are covered by runtime or explicit test edges", () => {
  const missing: string[] = [];
  for (const workspace of graph) {
    for (const local of globSync("**/*.{ts,tsx,js,jsx,mjs,cjs,mts}", {
      cwd: workspace.dir,
      exclude: ["**/node_modules/**", "**/dist/**"],
    })) {
      if (/(^|\/)(node_modules|dist|vendor|fixtures|gallery)\//.test(local)) continue;
      const file = join(workspace.dir, local);
      const testOnly = /(^|\/)(__tests__|tests|test)\/|\.(test|spec)\./.test(local);
      const edges = new Set([...workspace.deps, ...(testOnly ? (workspace.testDeps ?? []) : [])]);
      missing.push(...uncoveredImports(file, workspace.name, edges));
    }
  }
  expect(missing).toEqual([]);
});

function uncoveredImports(file: string, owner: string, edges: Set<string>): string[] {
  const missing: string[] = [];
  for (const imported of ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles) {
    const spec = imported.fileName;
    const target = spec.startsWith(".")
      ? relative(process.cwd(), resolve(dirname(file), spec))
      : null;
    const dep = graph.find((candidate) =>
      target !== null
        ? target.startsWith(candidate.dir + "/")
        : spec === candidate.name || spec.startsWith(candidate.name + "/"),
    );
    if (dep && dep.name !== owner && !edges.has(dep.name)) missing.push(`${file}: ${spec}`);
  }
  return missing;
}
