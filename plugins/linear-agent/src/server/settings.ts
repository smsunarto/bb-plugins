/**
 * The plugin's settings. The webhook URL and the OAuth callback URL are the
 * URLs of the plugin's two Hookdeck Sources, which the Hookdeck API reports
 * (see hookdeck-api.ts); `bb linear status` prints both.
 */
import type { BbPluginApi, PluginSettingsHandle, StandardSchemaV1 } from "@get-bb/plugin-sdk";
import { Schema } from "effect";

export const PLUGIN_ID = "linear-agent";

/**
 * The only path the listener answers; the plugin's Hookdeck CLI destination
 * forwards here. POST is a Linear webhook, GET is Linear's OAuth redirect.
 */
export const WEBHOOK_PATH = "/linear/webhook";

export const DEFAULT_WEBHOOK_PORT = 38950;

export const HOOKDECK_API_URL = "https://api.hookdeck.com/2026-09-01";
/** The Hookdeck connection, and its CLI destination, when `hookdeckConnection` is empty. */
export const DEFAULT_CONNECTION = "bb-linear-agent";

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

/**
 * The Linear API origin override, for testing against a fake Linear: empty
 * (Linear itself), or an http(s) origin on the loopback interface with no path.
 * Anything else is refused, so the setting can never send tokens or the client
 * secret to another host.
 */
export function loopbackOriginProblem(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "must be http(s)";
    if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
      return "must be a loopback origin (127.0.0.1, localhost or [::1])";
    }
    if (url.pathname !== "/" || url.search !== "" || url.hash !== "" || url.username !== "") {
      return "must be an origin only, with no path, query, fragment or credentials";
    }
    return null;
  } catch {
    return "must be an absolute URL";
  }
}

const loopbackOrigin = Schema.String.check(
  Schema.makeFilter((value) => (value === "" ? true : (loopbackOriginProblem(value) ?? true))),
);

/** `TEAM=projectId` pairs, one per line or comma-separated. */
const projectMapSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    const parsed = parseProjectMap(value);
    return parsed.ok ? true : parsed.error;
  }),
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
    label: "bb base URL for links",
    description:
      "The bb URL your browser opens, e.g. https://you.getbb.app, for the thread links Linear shows. Empty uses bb's configured app URL. The OAuth callback does not use it.",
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
    description: "The Hookdeck Source Linear sends webhooks to. The plugin creates it if missing.",
    experimental_schema: standard(name),
    default: "linear-agent",
  },
  hookdeckOAuthSource: {
    type: "string",
    label: "Hookdeck OAuth source name",
    description:
      "The Hookdeck Source Linear redirects the installing browser to. It accepts GET only, and the plugin creates it if missing. Its URL is the callback URL to register on the Linear OAuth app.",
    experimental_schema: standard(name),
    default: "linear-agent-oauth",
  },
  hookdeckConnection: {
    type: "string",
    label: "Hookdeck connection name",
    description: `The connection, and CLI destination, the plugin creates on the source and listens on. Empty uses ${DEFAULT_CONNECTION}. An existing connection must send to a CLI destination at ${WEBHOOK_PATH}.`,
    experimental_schema: standard(Schema.Union([Schema.Literal(""), name])),
    default: "",
  },
  hookdeckPath: {
    type: "string",
    label: "Hookdeck CLI",
    description: "The `hookdeck` executable, on bb's PATH or as an absolute path.",
    default: "hookdeck",
  },
  defaultProject: {
    type: "project",
    label: "Default bb project",
    description:
      "The bb project a Linear session starts its thread in when its team has no entry in the team map.",
    default: "",
  },
  projectMap: {
    type: "string",
    label: "Linear team → bb project",
    description:
      "One `TEAM=projectId` per line (or comma-separated), e.g. `ENG=proj_abc123`. TEAM is the Linear team key.",
    experimental_multiline: true,
    experimental_schema: standard(projectMapSchema),
    default: "",
  },
  threadProvider: {
    type: "string",
    label: "Thread provider",
    description: "The provider id for threads Linear starts. Empty uses the project's default.",
    default: "",
  },
  threadModel: {
    type: "string",
    label: "Thread model",
    description: "The model for threads Linear starts. Empty uses the provider's default.",
    default: "",
  },
  linearApiUrl: {
    type: "string",
    label: "Linear API origin (testing)",
    description:
      "Testing only: a loopback origin that stands in for https://api.linear.app. Empty uses Linear.",
    experimental_schema: standard(loopbackOrigin),
    default: "",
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
 * What the installing browser sees once Linear redirects it to the OAuth
 * Source: Hookdeck answers at once, before bb has seen the request, so it
 * cannot say whether the install worked. At most 1,000 characters.
 */
export const OAUTH_SOURCE_RESPONSE =
  "Hookdeck passed Linear's answer on to bb. This page cannot tell whether the install worked: run `bb linear status` to see the installed workspace or why the install failed. You can close this tab.";

export const LINEAR_API_ORIGIN = "https://api.linear.app";

/** Linear team keys are short letters and digits; allow some slack. */
const TEAM_KEY = /^[A-Za-z0-9_]{1,20}$/;
const PROJECT_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** Parses `projectMap`: team key (upper-cased) → bb project id. */
export function parseProjectMap(
  value: string,
): { ok: true; map: Map<string, string> } | { ok: false; error: string } {
  const map = new Map<string, string>();
  for (const raw of value.split(/[\n,]/)) {
    const entry = raw.trim();
    if (entry === "") continue;
    const [team, project, ...rest] = entry.split("=").map((part) => part.trim());
    if (rest.length > 0 || !team || !project || !TEAM_KEY.test(team) || !PROJECT_ID.test(project)) {
      return { ok: false, error: `"${entry.slice(0, 60)}" is not TEAM=projectId` };
    }
    map.set(team.toUpperCase(), project);
  }
  return { ok: true, map };
}

/** The bb project for a Linear team: its mapped project, else the default; null when neither is set. */
export function projectForTeam(settings: Settings, teamKey: string | null): string | null {
  const parsed = parseProjectMap(settings.projectMap);
  const mapped = parsed.ok && teamKey ? parsed.map.get(teamKey.toUpperCase()) : undefined;
  return mapped ?? (settings.defaultProject || null);
}

/** bb's base URL as the user's browser reaches it, for links Linear shows. */
export function bbBaseUrl(settings: Settings, appUrl: string | null): string | null {
  const base = settings.oauthRedirectBaseUrl || appUrl;
  return base ? trimSlash(base) : null;
}
