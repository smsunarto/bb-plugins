// Scripts built for a browser at run time: the libraries an ```app page may
// ask for, and the page a preview renders blocks with. Each is built at most
// once per load of the plugin.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { BuildOptions } from "esbuild";
import { Context, Effect, Layer } from "effect";
import type { AppLibrary } from "../core/app-block/appLibraries";
import { attempt, type CallFailed } from "./bb";
import { packagePath } from "./files/package";
import { SharedWork } from "./shared";

// Native esbuild and Playwright resolve their own binaries relative to their
// installed packages. Keep them out of BB's plugin bundles and startup path.
const fromPlugin = createRequire(import.meta.url);

const build = (options: BuildOptions) =>
  attempt(async () => {
    const esbuild: typeof import("esbuild") = fromPlugin("esbuild");
    const result = await esbuild.build({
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
  });

// Only these static entry points can be bundled. A sandbox never supplies a
// package name, path, import or JavaScript to the server-side build.
const LIBRARIES = {
  chart: {
    contents: 'import Chart from "chart.js/auto"; window.Chart = Chart',
    licenses: ["chart.js", "@kurkle/color"],
  },
  konva: { contents: 'import Konva from "konva"; window.Konva = Konva', licenses: ["konva"] },
  three: { contents: 'import * as THREE from "three"; window.THREE = THREE', licenses: ["three"] },
} satisfies Record<AppLibrary, { contents: string; licenses: string[] }>;

const license = (name: string) =>
  attempt(() => {
    const resolve =
      name === "@kurkle/color" ? createRequire(fromPlugin.resolve("chart.js")) : fromPlugin;
    const root = dirname(dirname(resolve.resolve(name)));
    return readFile(join(root, name === "chart.js" ? "LICENSE.md" : "LICENSE"), "utf8");
  });

const buildLibrary = Effect.fnUntraced(function* (name: AppLibrary) {
  const { contents, licenses } = LIBRARIES[name];
  const notices = yield* Effect.forEach(licenses, license, { concurrency: "unbounded" });
  return yield* build({
    stdin: { contents, resolveDir: packagePath() },
    banner: { js: `/*! ${notices.join("\n")} */` },
    supported: { "inline-script": false },
  });
});

export class Bundles extends Context.Service<
  Bundles,
  {
    /** A library an ```app page declared, as a script that sets its global. */
    readonly library: (name: AppLibrary) => Effect.Effect<string, CallFailed>;
    /** The offline preview page (app/preview-page.tsx), which sets `genuiPreview`. */
    readonly previewPage: Effect.Effect<string, CallFailed>;
  }
>()("genui/server/Bundles") {
  static readonly layer = Layer.effect(
    Bundles,
    Effect.map(SharedWork, ({ keep }) =>
      // A failed build is forgotten, so fixing the installation and retrying works.
      Bundles.of({
        library: (name) => keep(`bundle:${name}`, buildLibrary(name)),
        previewPage: keep(
          "bundle:preview-page",
          build({
            entryPoints: ["src/app/preview-page.tsx"],
            globalName: "genuiPreview",
            loader: { ".css": "empty" },
            // Testing Library's act() needs the development build of React.
            define: { "process.env.NODE_ENV": '"development"' },
          }),
        ),
      }),
    ),
  );
}
