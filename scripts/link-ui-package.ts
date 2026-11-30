/**
 * Link `@bb-plugins/ui` into each consuming plugin's local `node_modules` so
 * `bb plugin build` discovers its `bb.pluginTailwindContent` globs when
 * dependencies are hoisted to the workspace root.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TARGET = "../../../../packages/ui";

export function linkUiPackage(root = ROOT): number {
  const pluginsDir = join(root, "plugins");
  let linked = 0;
  for (const id of readdirSync(pluginsDir).sort()) {
    const manifestPath = join(pluginsDir, id, "package.json");
    if (!existsSync(manifestPath)) continue;
    const pkg = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const usesUi =
      Boolean(pkg.dependencies?.["@bb-plugins/ui"]) ||
      Boolean(pkg.devDependencies?.["@bb-plugins/ui"]);
    if (!usesUi) continue;

    const linkPath = join(pluginsDir, id, "node_modules", "@bb-plugins", "ui");
    let stat: ReturnType<typeof lstatSync> | null = null;
    try {
      stat = lstatSync(linkPath);
    } catch {
      stat = null;
    }

    if (stat !== null) {
      if (stat.isSymbolicLink()) {
        if (readlinkSync(linkPath) === TARGET) continue;
        unlinkSync(linkPath);
      } else {
        continue;
      }
    }

    mkdirSync(dirname(linkPath), { recursive: true });
    symlinkSync(TARGET, linkPath, "dir");
    linked += 1;
  }
  return linked;
}

if (import.meta.main) {
  const count = linkUiPackage();
  if (count > 0) {
    console.log(`Linked @bb-plugins/ui into ${count} plugin(s).`);
  }
}
