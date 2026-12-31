/**
 * The layers depend one way: core ← contract ← {host, server, app}, with
 * `files` beside contract for server and host only. A file importing against
 * that direction fails here, before it couples two tiers.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { expect, test } from "vite-plus/test";

const SRC = resolve(import.meta.dirname);

/** Which layers each layer may import from inside `src`. */
const ALLOWED: Record<string, readonly string[]> = {
  core: ["core"],
  contract: ["core", "contract"],
  files: ["core", "files"],
  host: ["core", "contract", "files", "host"],
  server: ["core", "contract", "files", "server"],
  app: ["core", "contract", "app"],
};

/** Files outside the layer folders, at paths that others name. */
const ENTRIES: Record<string, string> = {
  "host.ts": "host",
  "catalog/contract.ts": "contract",
};

/** The packages each layer may import; a layer left out may import any but Effect. */
const PACKAGES: Record<string, readonly string[]> = {
  core: ["zod", "yaml", "node:path", "node:crypto"],
  contract: ["zod", "@get-bb/plugin-sdk"],
  files: ["node:crypto", "node:fs", "node:fs/promises", "node:os", "node:path"],
};

const inSrc = (path: string) => relative(SRC, path).split(/[\\/]/).join("/");
const isTest = (path: string) =>
  /\.test\.tsx?$/.test(path) || inSrc(path).startsWith("server/test/");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /(?<!\.d)\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

const sources = files(SRC).filter((path) => !isTest(path));

type Import = { name: string; typeOnly: boolean };

/** Every module an import, a re-export, or a dynamic import names. */
function imports(source: string): Import[] {
  const statements =
    /^(?:import\s+["']([^"']+)["']|(?:import|export)\s+(type\s+)?(?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)?\s*from\s+["']([^"']+)["'])/gm;
  const dynamic = /\bimport\(\s*["'`]([^"'`]+)["'`]/g;
  return [
    ...[...source.matchAll(statements)].map(([, bare, type, from]) => ({
      name: (bare ?? from)!,
      typeOnly: type !== undefined,
    })),
    ...[...source.matchAll(dynamic)].map(([, name]) => ({ name: name!, typeOnly: false })),
  ];
}

const importsOf = (path: string) => imports(readFileSync(path, "utf8"));
const isEffect = (name: string) =>
  name === "effect" || name.startsWith("effect/") || name.startsWith("@bb-plugins/effect-bridge");

function layerOf(path: string): string | null {
  const name = inSrc(path);
  const first = name.split("/")[0]!;
  return ENTRIES[name] ?? (first in ALLOWED ? first : null);
}

test("every source file belongs to a layer", () => {
  expect(sources.filter((path) => layerOf(path) === null).map(inSrc)).toEqual([]);
});

test("the import reader sees static, side-effect, re-exported, and dynamic imports", () => {
  const source = `import { a } from "./a.ts";
import type { B } from "./b.ts";
import "./c.css";
export { d } from "./d.ts";
const e = await import("./e.ts");
import {
  f,
  type G,
} from "./f.ts";`;
  expect(imports(source)).toEqual([
    { name: "./a.ts", typeOnly: false },
    { name: "./b.ts", typeOnly: true },
    { name: "./c.css", typeOnly: false },
    { name: "./d.ts", typeOnly: false },
    { name: "./f.ts", typeOnly: false },
    { name: "./e.ts", typeOnly: false },
  ]);
});

test("imports between layers only point toward core", () => {
  const violations: string[] = [];
  for (const file of sources) {
    const layer = layerOf(file)!;
    for (const { name } of importsOf(file).filter(({ name }) => name.startsWith("."))) {
      const target = layerOf(resolve(dirname(file), name));
      if (target && !ALLOWED[layer]!.includes(target))
        violations.push(`${inSrc(file)} imports ${target} (${name})`);
    }
  }
  expect(violations).toEqual([]);
});

test("core, contract and files import only the packages they need", () => {
  const violations: string[] = [];
  for (const file of sources) {
    const allowed = PACKAGES[layerOf(file)!];
    if (allowed === undefined) continue;
    for (const { name } of importsOf(file))
      if (!name.startsWith(".") && !allowed.includes(name))
        violations.push(`${inSrc(file)} imports ${name}`);
  }
  expect(violations).toEqual([]);
});

test("Effect runs on the server only", () => {
  const violations: string[] = [];
  for (const file of sources.filter((path) => layerOf(path) !== "server"))
    for (const { name } of importsOf(file))
      if (isEffect(name)) violations.push(`${inSrc(file)} imports ${name}`);
  expect(violations).toEqual([]);
});

test("the page's bundle reaches no server-only package", () => {
  const seen = new Set<string>();
  const violations: string[] = [];
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const { name } of importsOf(file).filter(({ typeOnly }) => !typeOnly)) {
      if (name.startsWith("node:") || isEffect(name))
        violations.push(`${inSrc(file)} imports ${name}`);
      else if (name.startsWith(".") && /\.tsx?$/.test(name)) visit(resolve(dirname(file), name));
    }
  };
  visit(join(SRC, "app/app.tsx"));
  expect(seen.size).toBeGreaterThan(20);
  expect(violations).toEqual([]);
});
