import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    silent: "passed-only",
    name: "bb-plugin-linear-agent",
    include: ["test/**/*.test.ts"],
    exclude: ["node_modules/**"],
    globalSetup: ["../../scripts/test-tmp-root.mjs"],
  },
});
