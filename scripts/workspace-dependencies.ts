import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export interface Workspace {
  name: string;
  /** Repository-relative directory, such as `plugins/genui`. */
  dir: string;
  /** Workspace packages it depends on. */
  deps: string[];
  testDeps?: string[];
  scripts: Record<string, string>;
}

// Integration imports that are intentionally not runtime package dependencies.
const TEST_EDGES: Record<string, string[]> = {
  "@smsunarto/bb-plugin-captain": ["@smsunarto/bb-plugin-kitchen-sink"],
  "@smsunarto/bb-plugin-gtd-sidebar": [
    "@smsunarto/bb-plugin-genui",
    "@smsunarto/bb-plugin-source-control",
  ],
  "@smsunarto/bb-plugin-scott-tasks": [
    "@smsunarto/bb-plugin-captain",
    "@smsunarto/bb-plugin-linear-agent",
  ],
};
const TEST_PACKAGES = new Set(["@bb-plugins/testing"]);

const GROUPS = ["plugins", "packages"] as const;

export function readWorkspaces(root: string): Workspace[] {
  const workspaces: Workspace[] = [];
  for (const group of GROUPS) {
    for (const entry of readdirSync(join(root, group), { withFileTypes: true })) {
      const manifestPath = join(root, group, entry.name, "package.json");
      if (!entry.isDirectory() || !existsSync(manifestPath)) continue;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      const specs = {
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
      };
      if (typeof manifest.name !== "string") throw new Error(`Invalid workspace: ${manifestPath}`);
      const declared = Object.keys(specs).filter((name) =>
        String(specs[name]).startsWith("workspace:"),
      );
      workspaces.push({
        name: manifest.name,
        dir: `${group}/${entry.name}`,
        deps: declared.filter((name) => !TEST_PACKAGES.has(name)),
        testDeps: [
          ...declared.filter((name) => TEST_PACKAGES.has(name)),
          ...(TEST_EDGES[manifest.name] ?? []),
        ],
        scripts: manifest.scripts ?? {},
      });
    }
  }
  const names = new Set(workspaces.map((workspace) => workspace.name));
  if (
    names.size !== workspaces.length ||
    workspaces.some((workspace) =>
      [...workspace.deps, ...(workspace.testDeps ?? [])].some((name) => !names.has(name)),
    )
  ) {
    throw new Error("Incomplete workspace dependency graph");
  }
  return workspaces;
}

/** Every package that `files` can break, or "all" when a file outside a package changed. */
export function affected(
  files: readonly string[],
  workspaces: readonly Workspace[],
  mode: "test" | "runtime" = "test",
): Set<string> | "all" {
  const byDir = new Map(workspaces.map((workspace) => [workspace.dir, workspace.name]));
  const hit = new Set<string>();
  for (const file of files) {
    if (file.endsWith("/package.json") || file.endsWith("/tsconfig.json")) return "all";
    const owner = byDir.get(file.split("/").slice(0, 2).join("/"));
    if (owner === undefined) return "all";
    hit.add(owner);
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const workspace of workspaces) {
      if (
        hit.has(workspace.name) ||
        ![...workspace.deps, ...(mode === "test" ? (workspace.testDeps ?? []) : [])].some((dep) =>
          hit.has(dep),
        )
      )
        continue;
      hit.add(workspace.name);
      grew = true;
    }
  }
  return hit;
}
