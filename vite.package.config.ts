import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, dirname, resolve } from "node:path";
import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import { BROWSER_TESTS } from "./scripts/test-projects.ts";

// vp run loads this once per package. Keep the repo-wide lint and format policy at the root.
// These suites run entirely in-process. SDK/SQLite, browser and plugin integration
// tests always re-run against the installed tools.
export const cachedLibraries = [
  "effect-bridge",
  "header-bar",
  "instructions",
  "markdown-editor",
  "review-request",
];

export const tests = {
  globalSetup: [resolve(import.meta.dirname, "scripts/test-tmp-root.mjs")],
  setupFiles: [
    resolve(import.meta.dirname, "scripts/test-assert-guard.mjs"),
    resolve(import.meta.dirname, "packages/testing/src/dom-wait.ts"),
  ],
  clearMocks: false,
  isolate: true,
  testTimeout: 30_000,
  hookTimeout: 60_000,
  maxWorkers: Math.min(8, availableParallelism()),
  allowOnly: !process.env.CI,
};

const setup: Record<string, string> = {
  captain: "test/dismissals-setup.ts",
  genui: "test-setup.ts",
  "t3-composer": "test-setup.ts",
};

export function workspace(root: string, alias?: { find: RegExp; replacement: string }[]) {
  const name = basename(root);
  const plugin = basename(dirname(root)) === "plugins";
  return defineConfig({
    root,
    // Match the BB builder's import attribute for the embedded player in Node tests.
    plugins: [
      {
        name: "bb-video-player-bytes",
        async load(id) {
          if (!id.endsWith("/video-player/src/player.js.br")) return;
          const bytes = await readFile(id, "base64");
          return `export default new Uint8Array(Buffer.from("${bytes}", "base64"))`;
        },
      },
    ],
    define: plugin ? { __BB_PLUGIN_ID__: JSON.stringify(name) } : {},
    resolve: { tsconfigPaths: true, alias },
    test: {
      ...tests,
      name,
      include: ["**/*.test.{ts,tsx,js,jsx,mjs}"],
      exclude: ["**/node_modules/**", "**/dist/**", "**/vendor/**", BROWSER_TESTS],
      setupFiles: [...tests.setupFiles, ...(setup[name] ? [setup[name]] : [])],
      environment: name === "markdown-editor" ? "jsdom" : "node",
    },
    run: {
      tasks: plugin
        ? {
            // BB embeds checkout paths in the output and its watcher also owns dist/.
            bundle: {
              command: "bb plugin build .",
              dependsOn: ["bb-plugins#link-ui", ...(name === "monokai" ? ["check"] : [])],
              cache: false,
            },
          }
        : cachedLibraries.includes(name)
          ? {
              "test:unit": {
                command: "vp test run --maxWorkers=2",
                cache: {
                  input: [
                    { auto: true },
                    "src/**",
                    { base: "workspace", pattern: "bun.lock" },
                    { base: "workspace", pattern: "package.json" },
                    { base: "workspace", pattern: "vite*.ts" },
                  ],
                  output: [],
                  env: ["CI", "TZ", "LANG", "NODE_ENV"],
                  remote: false,
                },
              },
            }
          : {},
    },
  });
}
