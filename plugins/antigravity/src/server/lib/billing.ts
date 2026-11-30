import { defineRpcContract, type BbPluginApi, type PluginSettingsHandle } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { DEFAULT_GOOGLE_CLOUD_LOCATION } from "../../shared/antigravity.ts";

/** Setting descriptors for Google Cloud billing; `server.ts` defines them with the rest. */
export const billingSettingDescriptors = {
  googleCloudBilling: {
    type: "boolean",
    label: "Bill to Google Cloud",
    description:
      "Run Antigravity with Application Default Credentials (`AGY_ADC_AUTH`) so model requests go to Vertex AI and bill the Google Cloud project below instead of your Antigravity plan. Each thread switches at its next turn, when `agy` restarts and resumes the conversation. Only models the project can use are offered, usually Gemini only. Each host that runs threads needs `gcloud auth application-default login`.",
    default: false,
  },
  googleCloudProject: {
    type: "string",
    label: "Google Cloud project",
    description: "Project ID for Vertex AI requests and billing (`GOOGLE_CLOUD_PROJECT`).",
    default: "",
  },
  googleCloudLocation: {
    type: "string",
    label: "Google Cloud location",
    description: "Vertex AI location (`GOOGLE_CLOUD_LOCATION`): `global`, `us`, or `eu`.",
    default: DEFAULT_GOOGLE_CLOUD_LOCATION,
  },
} as const;

type BillingSettings = PluginSettingsHandle<typeof billingSettingDescriptors>;

export const billingStateSchema = z.object({
  /** Whether turns bill the project. Stays false while no project is set. */
  enabled: z.boolean(),
  project: z.string(),
  location: z.string(),
});

export type BillingState = z.infer<typeof billingStateSchema>;

export const billingGetMethod = "billing.get";
export const billingSetMethod = "billing.set";

export const billingRpcContract = defineRpcContract({
  [billingGetMethod]: {
    input: z.object({}),
    output: billingStateSchema,
    experimental_description:
      "Whether Antigravity turns bill a Google Cloud project through Vertex AI, and which one.",
  },
  [billingSetMethod]: {
    input: z.object({ enabled: z.boolean() }),
    output: billingStateSchema,
    experimental_description:
      "Turn Google Cloud billing on or off for Antigravity, from each thread's next turn. Fails while no project is set.",
  },
});

function toState(values: Awaited<ReturnType<BillingSettings["get"]>>): BillingState {
  const project = values.googleCloudProject.trim();
  return {
    enabled: values.googleCloudBilling && project !== "",
    project,
    location: values.googleCloudLocation.trim() || DEFAULT_GOOGLE_CLOUD_LOCATION,
  };
}

/** Lets other plugins, such as Usage Bar, read and flip Google Cloud billing. */
export function registerBilling(bb: BbPluginApi, settings: BillingSettings): void {
  bb.rpc.register(
    billingRpcContract,
    {
      async [billingGetMethod]() {
        return toState(await settings.get());
      },
      async [billingSetMethod]({ enabled }) {
        const current = await settings.get();
        if (enabled && current.googleCloudProject.trim() === "") {
          throw new Error("Set a Google Cloud project in Antigravity settings first.");
        }
        return toState(await settings.experimental_set({ googleCloudBilling: enabled }));
      },
    },
    {
      experimental_discoverable: true,
      experimental_description: "Google Cloud (Vertex AI) billing for Antigravity turns.",
    },
  );
}
