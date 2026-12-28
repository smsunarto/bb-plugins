import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

export interface Workspace {
  name: string;
  /** Repository-relative directory, such as `plugins/genui`. */
  dir: string;
  /** Workspace packages it depends on. */
  deps: string[];
  testDeps?: string[];
  scripts: Record<string, string>;
}

// Only cross-plugin integration imports need explicit development edges.
// Moon already discovers workspace: dependencies from the manifests.
const moonProject = z.object({
  dependsOn: z.array(z.object({ id: z.string(), scope: z.literal("development") })).default([]),
});

function integrationDeps(dir: string): string[] {
  const file = join(dir, "moon.yml");
  if (!existsSync(file)) return [];
  const config = moonProject.parse(Bun.YAML.parse(readFileSync(file, "utf8")));
  return config.dependsOn.map(({ id }) => `@smsunarto/bb-plugin-${id}`);
}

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
          ...integrationDeps(join(root, group, entry.name)),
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
    if (/\/(package\.json|tsconfig\.json|moon\.yml)$/.test(file)) return "all";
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
