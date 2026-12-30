import "vite-plus/test/config";
import { defineConfig } from "vite-plus";
import { tests } from "../../vite.package.config.ts";

// Only the explicit eval CLI selects the model driver. Normal checks stay offline.
const { action } = JSON.parse(process.env.CAPTAIN_EVAL ?? "{}");
export default defineConfig({
  define: { __BB_PLUGIN_ID__: '"captain"' },
  test: {
    ...tests,
    include: [
      action === "run" || action === "list"
        ? "scripts/captain-eval/driver.ts"
        : "scripts/captain-eval/*.spec.ts",
    ],
    setupFiles: ["scripts/captain-eval/isolate.ts"],
  },
});
