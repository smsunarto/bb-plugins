import { statSync } from "node:fs";
import { join } from "node:path";
import { appBundle } from "./app-bundle";
import { workspacePlugins } from "./plugin-package";

// Minified JS in decimal kB, before compression. Allow modest growth above
// the measured build. A single limit applies to both sizes for unsplit apps.
const limits: Record<string, number | { initial: number; total: number }> = {
  // Page slots share a deferred module. Only titles, routes and icons register up front.
  "agent-instructions": { initial: 70, total: 870 },
  agentation: { initial: 105, total: 575 },
  captain: { initial: 460, total: 535 },
  "dev-cloud": 65,
  devin: 90,
  dotfiles: { initial: 180, total: 860 },
  // The gallery and reply slots share the renderer after registration.
  genui: { initial: 25, total: 1030 },
  // The project folder menu (BBP-241) left 161 bytes under 530,
  // too little for the next small change.
  "gtd-sidebar": 535,
  "kitchen-sink": { initial: 400, total: 590 },
  "linear-agent": 230,
  machines: 40,
  monokai: 70,
  nanocode: 6,
  "scott-advisor": 230,
  "scott-secrets": 250,
  // The reader and rule execution settings share a deferred validation chunk. The review
  // inbox's menus and tooltips load with the page, not at startup.
  slopcop: { initial: 120, total: 395 },
  "source-control": 820,
  "t3-composer": { initial: 850, total: 990 },
  "t3-inline-vis": 30,
  "usage-bar": 30,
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
