import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findUnnamedPluginRoots, unnamedRootsInBuiltApps } from "./unnamed-plugin-root";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "unnamed-plugin-root-"));
  scratch.push(dir);
  return dir;
}

/** Bundles `source` minified, as `bb plugin build` does, and returns the JS. */
async function build(source: string): Promise<string> {
  const dir = scratchDir();
  writeFileSync(join(dir, "entry.ts"), source);
  const result = await Bun.build({ entrypoints: [join(dir, "entry.ts")], minify: true });
  if (!result.success) throw new AggregateError(result.logs, "fixture build failed");
  return result.outputs[0]!.text();
}

const filler = "x".repeat(140);

test("agrees with bb's nearest unclaimed name even when a global pairing exists", () => {
  // bb gives the root at 40 the nearer name at 61. Only the name at 0
  // remains, too far from 142. A different assignment would hide bb's warning.
  const js =
    "data-bb-plugin".padEnd(40) +
    "data-bb-plugin-root".padEnd(21) +
    "data-bb-plugin".padEnd(81) +
    "data-bb-plugin-root";
  expect(findUnnamedPluginRoots(js)).toEqual([142]);
});

test("a comment between a named mount's attributes passes once built", async () => {
  const source = `export const rootProps = (id: string) => ({
    "data-bb-plugin-root": "",
    // ${filler}
    "data-bb-plugin": id,
  });`;
  // The comment pushes the name past 120 characters in source only.
  expect(findUnnamedPluginRoots(source)).toHaveLength(1);
  expect(findUnnamedPluginRoots(await build(source))).toEqual([]);
});

test("a type alias beside a bare root read fails once built", async () => {
  const source = `type Mount = { "data-bb-plugin": string };
  export const inPlugin = (el: Element) => el.closest("[data-bb-plugin-root]") !== null;`;
  // The type's name marker claims the root in source; the bundle drops the type.
  expect(findUnnamedPluginRoots(source)).toEqual([]);
  expect(findUnnamedPluginRoots(await build(source))).toHaveLength(1);
});

test("scans app.js and every chunk app.meta.json lists, in each plugin's dist", () => {
  const plugins = scratchDir();
  const write = (path: string, text: string) => {
    mkdirSync(join(plugins, path, ".."), { recursive: true });
    writeFileSync(join(plugins, path), text);
  };
  write("named/dist/app.js", `x({"data-bb-plugin-root":"","data-bb-plugin":"named"})`);
  write("chunked/dist/app.js", `import "./chunks/a.js"`);
  write("chunked/dist/app.meta.json", JSON.stringify({ chunks: ["chunks/a.js"] }));
  write("chunked/dist/chunks/a.js", `e.closest("[data-bb-plugin-root]")`);
  write("chunked/dist/chunks/stale.js", `e.closest("[data-bb-plugin-root]")`);
  write("no-app/package.json", "{}");

  expect(unnamedRootsInBuiltApps(plugins)).toEqual([
    `chunked: dist/chunks/a.js: …e.closest("[data-bb-plugin-root]")…`,
  ]);
});
