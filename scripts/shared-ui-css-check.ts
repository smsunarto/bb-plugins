import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const TOKEN = /\bbbui-[a-f0-9]{12}-[a-z][a-z-]*/g;

/**
 * The JS files of a plugin's app bundle, relative to its `dist`: `app.js` plus every
 * chunk `app.meta.json` lists. bb 0.51 (SDK 0.6.216) splits apps into `dist/chunks/`;
 * older builds write no `chunks` and keep the whole app in `app.js`. The manifest,
 * not a glob, decides, so `server.js` and stale chunks from earlier builds never count.
 */
export function appBundleFiles(dist: string): string[] {
  const metaPath = join(dist, "app.meta.json");
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, "utf8")) : {};
  const chunks: unknown = meta.chunks;
  return ["app.js", ...(Array.isArray(chunks) ? chunks.map(String) : [])];
}

/** Collects the shared-control class tokens across a plugin's app bundle files. */
function bundleTokens(id: string, dist: string, missing: string[]): Set<string> {
  const tokens = new Set<string>();
  for (const file of appBundleFiles(dist)) {
    const path = join(dist, file);
    if (!existsSync(path)) {
      missing.push(`${id}: app.meta.json lists dist/${file}, which the build did not write`);
      continue;
    }
    for (const token of readFileSync(path, "utf8").match(TOKEN) ?? []) tokens.add(token);
  }
  return tokens;
}

function checkPlugin(pluginsDir: string, id: string, missing: string[]): void {
  const manifest = join(pluginsDir, id, "package.json");
  if (!existsSync(manifest)) return;
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (!pkg.dependencies?.["@bb-plugins/ui"] && !pkg.devDependencies?.["@bb-plugins/ui"]) return;
  const linkedPkg = join(pluginsDir, id, "node_modules", "@bb-plugins", "ui", "package.json");
  if (!existsSync(linkedPkg)) {
    missing.push(
      `${id}: missing plugins/${id}/node_modules/@bb-plugins/ui link (run bun scripts/link-ui-package.ts or bun install so bb plugin build scans @bb-plugins/ui Tailwind utilities)`,
    );
  }
  const dist = join(pluginsDir, id, "dist");
  if (!existsSync(join(dist, "app.js"))) {
    missing.push(`${id}: build the app before checking CSS`);
    return;
  }
  const candidates = bundleTokens(id, dist, missing);
  // A plugin using only non-control helpers (such as monokai importing native-shell)
  // has no shared control styles in its tree-shaken bundle.
  if (!candidates.size) {
    // linear-agent uses only helpers (Icon, Skeleton, StatusDot, cn), no shared controls.
    if (!["monokai", "linear-agent"].includes(id)) {
      missing.push(`${id}: shared controls missing from app bundle`);
    }
    return;
  }
  const path = join(dist, "app.css");
  const css = existsSync(path) ? readFileSync(path, "utf8") : "";
  for (const token of candidates) {
    if (!css.includes(`.${token}`)) missing.push(`${id}: missing ${token} in built CSS`);
  }
}

/** Returns one message per shared-UI consumer under `pluginsDir` whose built CSS lacks a control it uses. */
export function checkSharedUiCss(pluginsDir: string): string[] {
  const missing: string[] = [];
  for (const id of readdirSync(pluginsDir)) checkPlugin(pluginsDir, id, missing);
  return missing;
}

if (import.meta.main) {
  const missing = checkSharedUiCss("plugins");
  if (missing.length) throw new Error(missing.join("\n"));
  console.log("Shared UI CSS is present in every consumer bundle.");
}
