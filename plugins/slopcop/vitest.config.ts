import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL(".", import.meta.url)) } },
  test: {
    include: ["lib/**/*.test.ts", "test/**/*.test.ts", "test/**/*.test.tsx"],
    // A private TMPDIR and empty global git config per run, removed when it ends.
    globalSetup: ["@get-bb/plugin-sdk/testing/vitest-global-setup"],
    testTimeout: 15_000,
  },
});
