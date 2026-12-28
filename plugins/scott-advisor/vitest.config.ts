import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    silent: "passed-only",
    name: "bb-plugin-scott-advisor",
    include: ["test/**/*.test.ts", "test/**/*.test.tsx"],
    exclude: ["node_modules/**"],
    globalSetup: ["../../scripts/test-tmp-root.mjs"],
  },
});
