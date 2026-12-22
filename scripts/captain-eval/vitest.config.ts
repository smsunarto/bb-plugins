import { defineConfig } from "vitest/config";

const action = JSON.parse(process.env.CAPTAIN_EVAL ?? "{}").action;
const driver = action === "run" || action === "list";
export default defineConfig({
  define: { __BB_PLUGIN_ID__: JSON.stringify("captain") },
  test: {
    include: [driver ? "scripts/captain-eval/driver.ts" : "scripts/captain-eval/*.spec.ts"],
    globalSetup: ["./scripts/test-tmp-root.mjs"],
    setupFiles: ["./scripts/captain-eval/isolate.ts"],
    fileParallelism: false,
  },
});
