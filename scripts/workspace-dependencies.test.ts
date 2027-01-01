import { globSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript6";

import { expect, test } from "vite-plus/test";
import { readWorkspaces } from "./workspace-dependencies";

const graph = readWorkspaces(process.cwd());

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
