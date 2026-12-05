/**
 * The plugin's settings and the OAuth callback URL derived from them. The
 * README and `bb linear status` print that URL, so the Linear app is
 * registered with exactly what the plugin serves. The webhook URL is the
 * Hookdeck Source URL, which `hookdeck listen` reports (see hookdeck.ts).
 */
import type { BbPluginApi, PluginSettingsHandle, StandardSchemaV1 } from "@get-bb/plugin-sdk";
import { Schema } from "effect";

export const PLUGIN_ID = "linear-agent";

/** The only path the webhook listener answers; `hookdeck listen --path` forwards here. */
export const WEBHOOK_PATH = "/linear/webhook";

/** The `bb.http` route that receives Linear's OAuth redirect. */
export const CALLBACK_ROUTE = "/oauth/callback";

export const DEFAULT_WEBHOOK_PORT = 38950;

/** Empty, or an absolute http(s) URL with no query or fragment. */
const baseUrl = (protocols: readonly string[]) =>
  Schema.String.check(
    Schema.makeFilter((value) => {
      if (value === "") return true;
      try {
        const url = new URL(value);
        if (!protocols.includes(url.protocol)) return `must start with ${protocols.join(" or ")}//`;
        if (url.search !== "" || url.hash !== "") return "must not have a query or fragment";
        return true;
      } catch {
        return "must be an absolute URL";
      }
    }),
  );

/**
 * bb accepts a Standard Schema only as a plain object, and an Effect schema is
 * a function, so this hands bb a plain object over Effect's validator.
 */
function standard<T>(schema: Schema.Codec<T, T>): StandardSchemaV1<T, T> {
  return { "~standard": Schema.toStandardSchemaV1(schema)["~standard"] };
}

/** Hookdeck names: letters, digits, `-` and `_`, as its API accepts. */
const name = Schema.String.check(
  Schema.makeFilter((value) =>
    /^[A-Za-z0-9_-]{1,155}$/.test(value) ? true : "use letters, digits, - and _ only",
  ),
);

const port = Schema.Number.check(
  Schema.makeFilter((value) =>
    Number.isInteger(value) && value >= 1024 && value <= 65535
      ? true
      : "must be an integer from 1024 to 65535",
  ),
);

export const settingsDescriptors = {
  clientId: {
    type: "string",
    label: "Linear OAuth client ID",
    description: "From the Linear OAuth app (Settings → API → Applications).",
  },
  clientSecret: {
    type: "string",
    label: "Linear OAuth client secret",
    secret: true,
  },
  webhookSecret: {
    type: "string",
    label: "Linear webhook signing secret",
    description: "Verifies that webhook deliveries come from Linear.",
    secret: true,
  },
  webhookPort: {
    type: "number",
    label: "Webhook listener port",
    description:
      "Loopback port of the plugin's own webhook listener; `hookdeck listen` forwards to it.",
    experimental_schema: standard(port),
    default: DEFAULT_WEBHOOK_PORT,
  },
  oauthRedirectBaseUrl: {
    type: "string",
    label: "OAuth redirect base URL",
    description:
      "The bb URL your browser opens, e.g. https://you.getbb.app. Empty uses bb's configured app URL.",
    experimental_schema: standard(baseUrl(["https:", "http:"])),
    default: "",
  },
  hookdeckApiKey: {
    type: "string",
    label: "Hookdeck project API key",
    description:
      "The plugin runs `hookdeck listen` with it to receive Linear's webhooks. Create one at dashboard.hookdeck.com/settings/project/secrets.",
    secret: true,
  },
  hookdeckSource: {
    type: "string",
    label: "Hookdeck source name",
    description:
      "The Hookdeck Source Linear sends webhooks to. `hookdeck listen` creates it, and a CLI connection named cli-<source>, if missing.",
    experimental_schema: standard(name),
    default: "linear-agent",
  },
  hookdeckConnection: {
    type: "string",
    label: "Hookdeck connection name",
    description:
      "Optional. Listen only on this connection of the source; empty listens on all of them.",
    experimental_schema: standard(Schema.Union([Schema.Literal(""), name])),
    default: "",
  },
  hookdeckPath: {
    type: "string",
    label: "Hookdeck CLI",
    description: "The `hookdeck` executable, on bb's PATH or as an absolute path.",
    default: "hookdeck",
  },
} as const satisfies Parameters<BbPluginApi["settings"]["define"]>[0];

export type SettingsHandle = PluginSettingsHandle<typeof settingsDescriptors>;
export type Settings = Awaited<ReturnType<SettingsHandle["get"]>>;

/** The settings an install, a refresh, or a webhook needs and does not have. */
export function missingSettings(settings: Settings): string[] {
  const required = ["clientId", "clientSecret", "webhookSecret", "hookdeckApiKey"] as const;
  return required.filter((key) => !settings[key]);
}

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/**
 * Where Linear redirects the installing browser. `appUrl` is bb's configured
 * app URL, the default when the setting is empty.
 */
export function callbackUrl(settings: Settings, appUrl: string | null): string | null {
  const base = settings.oauthRedirectBaseUrl || appUrl;
  return base ? `${trimSlash(base)}/api/v1/plugins/${PLUGIN_ID}/http${CALLBACK_ROUTE}` : null;
}
