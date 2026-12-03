/** Fail when a built plugin app would lose bb's faster style scope.
 *
 * bb (0.51+) serves a plugin's utilities under the owned-root scope only when its
 * built app bundle names every plugin root. Its build and server count each
 * `data-bb-plugin-root` text with no `data-bb-plugin` within 120 characters as an
 * unnamed root, log a warning, and fall back to the slower legacy scope. A selector
 * or attribute read counts too, so a DOM pass that reads the root marker costs the
 * plugin its fast scope.
 *
 * The rule measures bytes in the minified bundle, so it runs on `dist`, not on
 * TypeScript source: a comment or a type alias in source moves or adds text the
 * bundle does not have. Run it after `bun run build` (CI's Build job does):
 *
 *   bun scripts/unnamed-plugin-root.ts [plugins-dir]
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { appBundleFiles } from "./shared-ui-css-check";

// Mirrors findUnnamedPluginRoots in bb's packages/plugin-build/src/scope-plugin-utilities.ts
// (desktop-v0.51.0), which apps/server/src/services/plugins/app-bundle.ts applies to app.js
// and every chunk.
const ROOT_MARKER = /data-bb-plugin-root/g;
const NAME_MARKER = /data-bb-plugin(?![-\w])/g;
const SEARCH_RADIUS = 120;

/** Offsets of root markers in `js` that bb would count as unnamed plugin roots. */
export function findUnnamedPluginRoots(js: string): number[] {
  const names = [...js.matchAll(NAME_MARKER)].map((match) => match.index);
  const claimed = new Set<number>();
  return [...js.matchAll(ROOT_MARKER)]
    .map((match) => match.index)
    .filter((root) => {
      let nearest: number | undefined;
      for (const name of names) {
        const distance = Math.abs(name - root);
        if (
          distance <= SEARCH_RADIUS &&
          !claimed.has(name) &&
          (nearest === undefined || distance < Math.abs(nearest - root))
        ) {
          nearest = name;
        }
      }
      if (nearest === undefined) return true;
      claimed.add(nearest);
      return false;
    });
}

/** One line per unnamed root across every built plugin app under `pluginsDir`. */
export function unnamedRootsInBuiltApps(pluginsDir: string): string[] {
  const found: string[] = [];
  for (const id of readdirSync(pluginsDir).sort()) {
    const dist = join(pluginsDir, id, "dist");
    if (!existsSync(join(dist, "app.js"))) continue;
    for (const file of appBundleFiles(dist)) {
      const path = join(dist, file);
      if (!existsSync(path)) continue; // shared-ui-css-check reports a missing chunk
      const js = readFileSync(path, "utf8");
      for (const index of findUnnamedPluginRoots(js)) {
        found.push(`${id}: dist/${file}: …${js.slice(Math.max(0, index - 50), index + 40)}…`);
      }
    }
  }
  return found;
}

if (import.meta.main) {
  const found = unnamedRootsInBuiltApps(process.argv[2] ?? "plugins");
  if (found.length > 0) {
    console.error(
      `bb serves these plugins the slower legacy style scope. Read data-bb-plugin instead (bb names every plugin mount), or set data-bb-plugin="<id>" next to data-bb-plugin-root:\n${found.join("\n")}`,
    );
    process.exit(1);
  }
  console.log("Every built plugin app names its roots.");
}
