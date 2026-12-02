/** bb (0.51+) serves a plugin the faster owned-root style scope only when its built app.js
 * names every plugin root. Its build counts each `data-bb-plugin-root` text with no
 * `data-bb-plugin` within 120 characters as an unnamed root, logs a warning, and falls back to
 * the slower legacy scope. A selector or attribute read counts too, so a DOM pass that reads
 * the root marker costs the plugin its fast scope.
 *
 * This applies the same check to plugin and shared-package sources, comments removed as the
 * minifier would. Bundled third-party code is not covered; bb's build warning still is. */
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stripComments } from "./style-contract";

// Mirrors findUnnamedPluginRoots in bb's packages/plugin-build/src/scope-plugin-utilities.ts.
const ROOT_MARKER = /data-bb-plugin-root/g;
const NAME_MARKER = /data-bb-plugin(?![-\w])/g;
const SEARCH_RADIUS = 120;

function findUnnamedPluginRoots(js: string): number[] {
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

function shippedSources(): string[] {
  return execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => /^(?:plugins|packages)\/.+\.tsx?$/.test(file))
    .filter((file) => !/\/(?:dist|node_modules|test|tests|__tests__)\//.test(file))
    .filter((file) => !/\.(?:test|spec|stories|d)\.tsx?$/.test(file));
}

test("the check flags a bare root read and accepts a named root", () => {
  expect(findUnnamedPluginRoots(`el.closest("[data-bb-plugin-root]")`)).toHaveLength(1);
  expect(findUnnamedPluginRoots(`el.closest("[data-bb-plugin]")`)).toHaveLength(0);
  expect(
    findUnnamedPluginRoots(`{ "data-bb-plugin-root": "", "data-bb-plugin": pluginId }`),
  ).toHaveLength(0);
});

test("no plugin source reads or sets data-bb-plugin-root without data-bb-plugin", () => {
  const offenders = shippedSources().flatMap((file) => {
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      return []; // deleted in the working tree
    }
    const code = stripComments(source, file);
    return findUnnamedPluginRoots(code).map(
      (index) => `${file}:${code.slice(0, index).split("\n").length}`,
    );
  });
  expect(
    offenders,
    'Read data-bb-plugin instead (bb names every plugin mount), or set data-bb-plugin="<id>" next to data-bb-plugin-root.',
  ).toEqual([]);
});
