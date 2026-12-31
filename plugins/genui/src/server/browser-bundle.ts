import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BuildOptions } from "esbuild";
import type { AppLibrary } from "../core/app-block/appLibraries";
import { packagePath } from "./files/data-source";

// Native esbuild and Playwright resolve their own binaries relative to their
// installed packages. Keep them out of BB's plugin bundles and startup path.
const fromPlugin = createRequire(import.meta.url);

export async function browserBundle(options: BuildOptions): Promise<string> {
  const { build }: typeof import("esbuild") = fromPlugin("esbuild");
  const result = await build({
    absWorkingDir: packagePath(),
    bundle: true,
    platform: "browser",
    format: "iife",
    minify: true,
    target: "es2022",
    legalComments: "inline",
    ...options,
    write: false,
  });
  return result.outputFiles[0].text;
}

// Only these static entry points can be bundled. A sandbox never supplies a
// package name, path, import or JavaScript to the server-side build.
const entries = {
  chart: {
    contents: 'import Chart from "chart.js/auto"; window.Chart = Chart',
    licenses: ["chart.js", "@kurkle/color"],
  },
  konva: { contents: 'import Konva from "konva"; window.Konva = Konva', licenses: ["konva"] },
  three: { contents: 'import * as THREE from "three"; window.THREE = THREE', licenses: ["three"] },
} satisfies Record<AppLibrary, { contents: string; licenses: string[] }>;

async function license(name: string) {
  const resolve =
    name === "@kurkle/color" ? createRequire(fromPlugin.resolve("chart.js")) : fromPlugin;
  const root = dirname(dirname(resolve.resolve(name)));
  return readFile(join(root, name === "chart.js" ? "LICENSE.md" : "LICENSE"), "utf8");
}

async function buildLibrary(name: AppLibrary) {
  const { contents, licenses } = entries[name];
  const notices = await Promise.all(licenses.map(license));
  return browserBundle({
    stdin: { contents, resolveDir: packagePath() },
    banner: { js: `/*! ${notices.join("\n")} */` },
    supported: { "inline-script": false },
  });
}

// At most three bundles for this generation of the plugin. A failed build
// drops out immediately so fixing the installation and retrying works.
const scripts = new Map<AppLibrary, Promise<string>>();

export function appLibrary(name: AppLibrary): Promise<string> {
  const cached = scripts.get(name);
  if (cached) return cached;
  const pending = buildLibrary(name).catch((error) => {
    scripts.delete(name);
    throw error;
  });
  scripts.set(name, pending);
  return pending;
}
