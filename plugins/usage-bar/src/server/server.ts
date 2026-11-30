import { makePluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Layer } from "effect";
import { z } from "zod";
import type { AntigravityReader } from "./lib/antigravity.ts";
import type { BillingClient } from "./lib/antigravity-billing.ts";
import {
  type CloudSpendReader,
  createCloudSpendReader,
  parseExportTable,
} from "./lib/cloud-spend.ts";
import { menuBar } from "./lib/menu-bar.ts";

/**
 * Tests replace the Antigravity reader, which would otherwise run the machine's `agy`,
 * and the billing client, which would otherwise call the Antigravity plugin.
 */
export function usageBarPlugin(
  options: {
    readAntigravity?: AntigravityReader;
    billing?: BillingClient;
    readCloudSpend?: CloudSpendReader;
  } = {},
) {
  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settings = bb.settings.define({
      cloudBillingExportTable: {
        type: "string",
        label: "Google Cloud billing export table",
        description:
          "BigQuery table of the Cloud Billing export (`project.dataset.table`) for the account that pays for Antigravity's Google Cloud project. When set, the Antigravity menu shows that project's spend today and over the last 7 days. The bb server reads it with its Application Default Credentials, which need BigQuery access to the table.",
        default: "",
        experimental_schema: z
          .string()
          .refine((value) => value.trim() === "" || parseExportTable(value) !== null, {
            message: "Use project.dataset.table, as BigQuery copies it.",
          }),
      },
    });
    const runtime = await makePluginRuntime(bb, Layer.empty);
    bb.background.service("menu-bar", {
      start: runtime.service(
        menuBar(bb, options.readAntigravity, options.billing, {
          read: options.readCloudSpend ?? createCloudSpendReader(),
          table: async () => (await settings.get()).cloudBillingExportTable,
        }),
      ),
    });
  };
}

export default usageBarPlugin();
