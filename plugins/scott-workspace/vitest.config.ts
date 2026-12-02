import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    silent: "passed-only",
    name: "bb-plugin-scott-workspace",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["node_modules/**"],
    environment: "node",
    globalSetup: ["../../scripts/test-tmp-root.mjs"],
  },
});
