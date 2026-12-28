import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    silent: "passed-only",
    name: "bb-plugin-linear-agent",
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    exclude: ["node_modules/**"],
    globalSetup: ["../../scripts/test-tmp-root.mjs"],
    testTimeout: 15_000,
  },
});
