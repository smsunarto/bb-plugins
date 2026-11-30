import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** The Antigravity provider plugin, which owns the Google Cloud billing setting. */
export const ANTIGRAVITY_PLUGIN_ID = "antigravity";

/** plugins/antigravity/src/server/lib/billing.ts: `billingStateSchema`. */
const billingStateSchema = z.object({
  enabled: z.boolean(),
  project: z.string(),
});

/**
 * Whether Antigravity turns bill a Google Cloud project instead of the plan.
 * Mirrored by `struct Billing` in native/UsageBar.swift.
 */
export type AntigravityBilling = z.infer<typeof billingStateSchema>;

export type BillingClient = {
  /** Null when the Antigravity plugin is missing or too old to have billing. */
  get(signal: AbortSignal): Promise<AntigravityBilling | null>;
  /** Rejects with the plugin's reason, such as no project set. */
  set(enabled: boolean, signal: AbortSignal): Promise<AntigravityBilling>;
};

export function createBillingClient(bb: BbPluginApi): BillingClient {
  return {
    async get(signal) {
      try {
        return await bb.sdk.plugins.callRpc({
          pluginId: ANTIGRAVITY_PLUGIN_ID,
          method: "billing.get",
          input: {},
          outputSchema: billingStateSchema,
          signal,
        });
      } catch {
        return null;
      }
    },
    set(enabled, signal) {
      return bb.sdk.plugins.callRpc({
        pluginId: ANTIGRAVITY_PLUGIN_ID,
        method: "billing.set",
        input: { enabled },
        outputSchema: billingStateSchema,
        signal,
      });
    },
  };
}
