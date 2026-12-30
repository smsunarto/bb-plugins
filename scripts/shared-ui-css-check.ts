import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { transform, type Selector } from "lightningcss";
import { appBundle } from "./app-bundle";
import { sheetClasses } from "./shared-ui-styles";

/** A whole class, or the prefix `styles.ts` puts before each of its names. */
const TOKEN = /\bbbui-[a-f0-9]{12}-(?:[a-z][a-z-]*)?/g;
const PREFIX = /-$/;

/**
 * Collects the shared-control class tokens across a plugin's app bundle files. A prefix stands for
 * every class of its stylesheet, since the bundle holds all their names.
 */
function bundleTokens(
  id: string,
  dist: string,
  sheets: ReadonlyMap<string, readonly string[]>,
  missing: string[],
): Set<string> {
  const tokens = new Set<string>();
  for (const file of appBundle(dist).all) {
    const path = join(dist, file);
    if (!existsSync(path)) {
      missing.push(`${id}: app.meta.json lists dist/${file}, which the build did not write`);
      continue;
    }
    for (const token of readFileSync(path, "utf8").match(TOKEN) ?? []) {
      const classes = PREFIX.test(token) ? sheets.get(token) : [token];
      if (!classes) missing.push(`${id}: ${file} has classes of another kit version, ${token}`);
      for (const name of classes ?? []) tokens.add(name);
    }
  }
  return tokens;
}

/** Read actual class names, including controls inside :where(:not(...)). */
function controlClasses(path: string): Set<string> {
  const classes = new Set<string>();
  function collect(selector: Selector) {
    for (const part of selector) {
      if (part.type === "class" && part.name.startsWith("bbui-")) classes.add(part.name);
      if (part.type !== "pseudo-class" || !("selectors" in part)) continue;
      if (part.kind === "host") {
        if (part.selectors) collect(part.selectors);
      } else {
        part.selectors.forEach(collect);
      }
    }
  }
  if (existsSync(path)) {
    transform({ filename: path, code: readFileSync(path), visitor: { Selector: collect } });
  }
  return classes;
}

function checkPlugin(
  pluginsDir: string,
  id: string,
  sheets: ReadonlyMap<string, readonly string[]>,
  missing: string[],
): void {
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
  const candidates = bundleTokens(id, dist, sheets, missing);
  // A plugin using only non-control helpers (such as monokai importing native-shell)
  // has no shared control styles in its tree-shaken bundle.
  if (!candidates.size) {
    // linear-agent and t3-inline-vis use helpers such as Icon, Skeleton and cn.
    if (!["monokai", "linear-agent", "t3-inline-vis"].includes(id)) {
      missing.push(`${id}: shared controls missing from app bundle`);
    }
    return;
  }
  const classes = controlClasses(join(dist, "app.css"));
  for (const token of candidates) {
    if (!classes.has(token)) missing.push(`${id}: missing ${token} in built CSS`);
  }
}

/** Returns one message per shared-UI consumer under `pluginsDir` whose built CSS lacks a control it uses. */
export function checkSharedUiCss(pluginsDir: string): string[] {
  const missing: string[] = [];
  const sheets = sheetClasses();
  for (const id of readdirSync(pluginsDir)) checkPlugin(pluginsDir, id, sheets, missing);
  return missing;
}

if (import.meta.main) {
  const missing = checkSharedUiCss("plugins");
  if (missing.length) throw new Error(missing.join("\n"));
  console.log("Shared UI CSS is present in every consumer bundle.");
}
