import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const missing: string[] = [];
for (const id of readdirSync("plugins")) {
  const manifest = join("plugins", id, "package.json");
  if (!existsSync(manifest)) continue;
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  if (!pkg.dependencies?.["@bb-plugins/ui"] && !pkg.devDependencies?.["@bb-plugins/ui"]) continue;
  const linkedPkg = join("plugins", id, "node_modules", "@bb-plugins", "ui", "package.json");
  if (!existsSync(linkedPkg)) {
    missing.push(
      `${id}: missing plugins/${id}/node_modules/@bb-plugins/ui link (run bun scripts/link-ui-package.ts or bun install so bb plugin build scans @bb-plugins/ui Tailwind utilities)`,
    );
  }
  const appPath = join("plugins", id, "dist/app.js");
  if (!existsSync(appPath)) {
    missing.push(`${id}: build the app before checking CSS`);
    continue;
  }
  const candidates = new Set(
    readFileSync(appPath, "utf8").match(/\bbbui-[a-f0-9]{12}-[a-z][a-z-]*/g) ?? [],
  );
  // A plugin using only non-control helpers (such as monokai importing native-shell)
  // has no shared control styles in its tree-shaken bundle.
  if (!candidates.size) {
    if (!["monokai"].includes(id)) missing.push(`${id}: shared controls missing from app bundle`);
    continue;
  }
  const path = join("plugins", id, "dist/app.css");
  const css = existsSync(path) ? readFileSync(path, "utf8") : "";
  for (const token of candidates) {
    if (!css.includes(`.${token}`)) missing.push(`${id}: missing ${token} in built CSS`);
  }
}
if (missing.length) throw new Error(missing.join("\n"));
console.log("Shared UI CSS is present in every consumer bundle.");
