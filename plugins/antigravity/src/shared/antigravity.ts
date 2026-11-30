import { z } from "zod";

/** Stable provider id. Threads persist it, so it never changes. */
export const ANTIGRAVITY_PROVIDER_ID = "antigravity";

/** Runtime plugin id derived from `@smsunarto/bb-plugin-antigravity`. */
export const ANTIGRAVITY_PLUGIN_ID = "antigravity";

/** Custom ACP dialect id registered in `src/host/dialect.ts`. */
export const ANTIGRAVITY_DIALECT_ID = "antigravity";

/** Vertex AI location `agy` uses when the setting is blank. */
export const DEFAULT_GOOGLE_CLOUD_LOCATION = "global";

/** Non-secret settings passed from the server declaration into provider options. */
export const antigravitySettingsSchema = z.object({
  sandboxEnabled: z.boolean().default(false),
  disableTelemetry: z.boolean().default(false),
  defaultAgent: z.string().default(""),
  executablePath: z.string().default(""),
  googleCloudBilling: z.boolean().default(false),
  googleCloudProject: z.string().default(""),
  googleCloudLocation: z.string().default(DEFAULT_GOOGLE_CLOUD_LOCATION),
});

export type AntigravitySettings = z.infer<typeof antigravitySettingsSchema>;

export function parseAntigravitySettings(raw: unknown): AntigravitySettings {
  const parsed = antigravitySettingsSchema.safeParse(raw);
  return parsed.success ? parsed.data : antigravitySettingsSchema.parse({});
}

/**
 * Environment that makes `agy` sign in with Application Default Credentials and
 * send model requests to Vertex AI, billed to the project. Empty when Google
 * Cloud billing is off or has no project, so the CLI keeps its own sign-in.
 */
export function googleCloudBillingEnv(settings: AntigravitySettings): Record<string, string> {
  const project = settings.googleCloudProject.trim();
  if (!settings.googleCloudBilling || project === "") return {};
  return {
    AGY_ADC_AUTH: "true",
    GOOGLE_CLOUD_PROJECT: project,
    GOOGLE_CLOUD_LOCATION: settings.googleCloudLocation.trim() || DEFAULT_GOOGLE_CLOUD_LOCATION,
  };
}
