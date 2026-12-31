/**
 * The layers depend one way: core ← contract ← {server, app}. A file importing
 * against that direction fails here, before it couples two tiers. Dynamic
 * imports count too, since a lazily loaded tab couples layers just the same.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, test } from "vite-plus/test";

const SRC = resolve(import.meta.dirname);

/** Which layers each layer may import from inside `src`. */
const ALLOWED: Record<string, readonly string[]> = {
  core: ["core"],
  contract: ["core", "contract"],
  server: ["core", "contract", "server"],
  app: ["core", "contract", "app"],
};

const isTest = (path: string) => /\.test\.tsx?$/.test(path);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

/** Every module an import, a re-export, a bare import or an `import()` names. */
function specifiers(source: string): string[] {
  return [
    ...source.matchAll(/^(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/gms),
    ...source.matchAll(/^import\s+["']([^"']+)["']/gm),
    ...source.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
  ].map((match) => match[1]!);
}

function layerOf(path: string): string | null {
  const first = relative(SRC, path).split(/[\\/]/)[0]!;
  return first in ALLOWED ? first : null;
}

/** `file imports specifier` for every import in `layers` that `forbidden` rejects. */
function violations(
  layers: readonly string[],
  forbidden: (specifier: string, layer: string, file: string) => boolean,
): string[] {
  return files(SRC).flatMap((file) => {
    const layer = layerOf(file);
    if (!layer || !layers.includes(layer)) return [];
    return specifiers(readFileSync(file, "utf8"))
      .filter((specifier) => forbidden(specifier, layer, file))
      .map((specifier) => `${relative(SRC, file)} imports ${specifier}`);
  });
}

const isEffect = (name: string) =>
  name === "effect" || name.startsWith("effect/") || name.startsWith("@bb-plugins/effect-bridge");

test("the import reader sees static, bare, multi-line and dynamic imports", () => {
  const source = [
    'import "./side.ts";',
    'import {\n  a,\n  b,\n} from "./many.ts";',
    'export { c } from "./again.ts";',
    'const tab = lazy(() => import("./tab.tsx"));',
  ].join("\n");
  expect(specifiers(source).toSorted()).toEqual([
    "./again.ts",
    "./many.ts",
    "./side.ts",
    "./tab.tsx",
  ]);
});

test("imports between layers only point toward core", () => {
  expect(
    violations(Object.keys(ALLOWED), (specifier, layer, file) => {
      if (!specifier.startsWith(".")) return false;
      const target = layerOf(resolve(dirname(file), specifier));
      return target !== null && !ALLOWED[layer]!.includes(target);
    }),
  ).toEqual([]);
});

test("core and contract import only zod, and contract the SDK's contract helpers", () => {
  const allowed: Record<string, readonly string[]> = {
    core: ["zod"],
    contract: ["zod", "@get-bb/plugin-sdk"],
  };
  expect(
    violations(
      ["core", "contract"],
      (specifier, layer, file) =>
        !isTest(file) && !specifier.startsWith(".") && !allowed[layer]!.includes(specifier),
    ),
  ).toEqual([]);
});

test("Effect runs on the server only: app, core and contract stay Effect-free", () => {
  expect(violations(["core", "contract", "app"], (specifier) => isEffect(specifier))).toEqual([]);
});
test("only the server entry binds Effect to the Plugin SDK", () => {
  const binding = violations(
    ["server"],
    (specifier, _layer, file) => !isTest(file) && specifier.startsWith("@bb-plugins/effect-bridge"),
  );
  expect(binding).toEqual(["server/runtime.ts imports @bb-plugins/effect-bridge"]);
});

test("bb starts without the tabs, the settings and the Adopt dialog, which load after it", () => {
  const started = new Set<string>();
  const visit = (file: string) => {
    if (started.has(file)) return;
    started.add(file);
    // A lazy `import()` and an erased `import type` load nothing at the start.
    const source = readFileSync(file, "utf8")
      .replace(/\bimport\(/g, "later(")
      .replace(/^import type\b[^;]*;/gms, "");
    for (const specifier of specifiers(source))
      if (specifier.startsWith(".")) visit(resolve(dirname(file), specifier));
  };
  visit(join(SRC, "app/app.tsx"));
  const names = [...started].map((file) => relative(join(SRC, "app"), file));
  expect(names).toEqual(expect.arrayContaining(["banner.tsx", "header-row.tsx"]));
  const later = new Set([
    "overview.tsx",
    "routines.tsx",
    "plan-tab.tsx",
    "settings.tsx",
    "adopt-dialog.tsx",
  ]);
  expect(names.filter((name) => later.has(name))).toEqual([]);
});
