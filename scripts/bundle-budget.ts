import { statSync } from "node:fs";
import { join } from "node:path";
import { appBundle } from "./app-bundle";
import { workspacePlugins } from "./plugin-package";

// Minified JS in decimal kB, before compression. Allow modest growth above
// the measured build. A single limit applies to both sizes for unsplit apps.
const limits: Record<string, number | { initial: number; total: number }> = {
  "account-pool-plus": 380,
  "agent-instructions": { initial: 430, total: 1020 },
  agentation: 590,
  captain: 520,
  devin: 90,
  dotfiles: { initial: 180, total: 860 },
  genui: 1170,
  "gtd-sidebar": 520,
  "kitchen-sink": { initial: 400, total: 570 },
  "linear-agent": 230,
  monokai: 70,
  "scott-secrets": 250,
  "scott-tasks": { initial: 1140, total: 1650 },
  "scott-workspace": 740,
  slopcop: 330,
  "source-control": 820,
  "t3-composer": { initial: 860, total: 930 },
  traces: 380,
  vimium: 65,
};

export function bundleBytes(dist: string) {
  // A missing manifest must not turn a split app into an apparent single file.
  statSync(join(dist, "app.meta.json"));
  const { all, initial } = appBundle(dist);
  const eager = new Set(initial);
  let entryBytes = 0;
  let totalBytes = 0;
  for (const file of all) {
    const size = statSync(join(dist, file)).size;
    if (eager.has(file)) entryBytes += size;
    totalBytes += size;
  }
  return { initial: entryBytes, total: totalBytes };
}

export function checkBudget(id: string, bytes: ReturnType<typeof bundleBytes>): string[] {
  const limit = limits[id];
  if (limit === undefined) return [`${id}: set a JavaScript budget in scripts/bundle-budget.ts`];
  const errors: string[] = [];
  for (const kind of ["initial", "total"] as const) {
    const max = (typeof limit === "number" ? limit : limit[kind]) * 1000;
    if (bytes[kind] > max) {
      errors.push(`${id}: ${kind} JS is ${bytes[kind]} bytes (+${bytes[kind] - max} over ${max})`);
    }
  }
  return errors;
}

if (import.meta.main) {
  const errors: string[] = [];
  for (const plugin of workspacePlugins(process.cwd())) {
    if (!plugin.manifest.bb?.app) continue;
    const bytes = bundleBytes(join(plugin.dir, "dist"));
    console.log(`${plugin.id}: ${bytes.initial} initial, ${bytes.total} total JS bytes`);
    errors.push(...checkBudget(plugin.id, bytes));
  }
  if (errors.length) throw new Error(errors.join("\n"));
}
