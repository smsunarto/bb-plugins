import { makePluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Layer } from "effect";
import type { AntigravityReader } from "./lib/antigravity.ts";
import { type ForecastDeps, registerCodexReset } from "./lib/codex-reset.ts";
import { menuBar } from "./lib/menu-bar.ts";

/**
 * Tests replace the Antigravity reader, which would otherwise run the machine's
 * `agy`, and the forecast's clock and fetch, which would read codex-reset.com.
 */
export function usageBarPlugin(
  options: { readAntigravity?: AntigravityReader; forecast?: Omit<ForecastDeps, "kv"> } = {},
) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const runtime = await makePluginRuntime(bb, Layer.empty);
    registerCodexReset(bb, runtime, options.forecast);
    bb.background.service("menu-bar", {
      start: runtime.service(menuBar(bb, options.readAntigravity)),
    });
  };
}

export default usageBarPlugin();
