import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { tsconfigPaths: true },
  // As `bb plugin build` defines it: the shadcn overlays name their portal roots for the plugin.
  define: { __BB_PLUGIN_ID__: JSON.stringify("source-control") },
  test: {
    silent: "passed-only",
    // Tests that run Git or a browser pass 5 s on a busy machine.
    testTimeout: 15_000,
    name: "bb-plugin-source-control",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["node_modules/**"],
    globalSetup: ["../../scripts/test-tmp-root.mjs"],
    testTimeout: 15_000,
  },
});
