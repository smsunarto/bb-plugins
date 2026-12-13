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

/** Empty, or an absolute http(s) URL with no credentials, query or fragment. */
const baseUrl = (protocols: readonly string[]) =>
  Schema.String.check(
    Schema.makeFilter((value) => {
      if (value === "") return true;
      try {
        const url = new URL(value);
        if (!protocols.includes(url.protocol)) return `must start with ${protocols.join(" or ")}//`;
        if (url.username !== "" || url.password !== "") {
          return "must not contain credentials (user:password@): Linear shows this link";
        }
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

/** `[workspace:]TEAM[/label]=projectId` and `workspace:*=projectId` entries, one per line or comma-separated. */
const projectMapSchema = Schema.String.check(
  Schema.makeFilter((value) => {
    const parsed = parseProjectMap(value);
    return parsed.ok ? true : parsed.error;
  }),
);

export const DEFAULT_ROUTING_CONFIDENCE = 0.8;

const confidence = Schema.Number.check(
  Schema.makeFilter((value) =>
    Number.isFinite(value) && value >= 0 && value <= 1 ? true : "must be a number from 0 to 1",
  ),
);

const port = Schema.Number.check(
  Schema.makeFilter((value) =>
    Number.isInteger(value) && value >= 1024 && value <= 65535
      ? true
      : "must be an integer from 1024 to 65535",
  ),
);

/**
 * Said on every secret setting: activities.ts `redact` skips configured values
 * shorter than MIN_KNOWN_SECRET in what bb sends to Linear.
 */
const SHORT_SECRET_NOTE =
  "bb removes it from text it sends to Linear, but not a value shorter than 4 characters.";

export const settingsDescriptors = {
  clientId: {
    type: "string",
    label: "Linear OAuth client ID",
    description: "From the Linear OAuth app (Settings → API → Applications).",
  },
  clientSecret: {
    type: "string",
    label: "Linear OAuth client secret",
    description: `From the Linear OAuth app. ${SHORT_SECRET_NOTE}`,
    secret: true,
  },
  webhookSecret: {
    type: "string",
    label: "Linear webhook signing secret",
    description: `Verifies that webhook deliveries come from Linear. ${SHORT_SECRET_NOTE}`,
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
    description: `The plugin runs \`hookdeck listen\` with it to receive Linear's webhooks. Create one at dashboard.hookdeck.com/settings/project/secrets. ${SHORT_SECRET_NOTE}`,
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
      "The shared fallback: the bb project a Linear session from any installed workspace starts its thread in when neither the team map (including a `workspace:*` default) nor a confident repository suggestion picks one.",
    default: "",
  },
  projectMap: {
    type: "string",
    label: "Linear team (and label) → bb project",
    description:
      "One entry per line (or comma-separated): `TEAM=projectId`, `TEAM/label=projectId`, or either prefixed with a workspace, `workspace:TEAM=projectId`, plus `workspace:*=projectId` for a workspace's own default. TEAM is the Linear team key; workspace is the workspace's URL key (linear.app/<key>) or organization id. An entry without a workspace applies only while exactly one Linear workspace is installed; with several, it is ignored (bb logs a warning once), so prefix each with its workspace. A label entry wins over its team's plain entry, an entry naming the workspace over one without, and a later entry over an earlier one. A team with no entry is routed by Linear's repository suggestions (never to a project the map gives only to other workspaces), else to the workspace's default, else to the default project.",
    experimental_multiline: true,
    experimental_schema: standard(projectMapSchema),
    default: "",
  },
  stateMap: {
    type: "string",
    label: "Workflow status overrides",
    description:
      'Optional JSON keyed by team UUID, then state UUID, e.g. {"team-uuid":{"state-uuid":"in_review"}}. Other states follow Linear. Use backlog, todo, in_progress, in_review, done or canceled.',
    experimental_multiline: true,
    default: "",
  },
  routingConfidence: {
    type: "number",
    label: "Repository suggestion confidence",
    description:
      "For a team with no map entry, Linear's top repository suggestion picks the bb project when its confidence is at least this (0 to 1). Below it, the default project is used.",
    experimental_schema: standard(confidence),
    default: DEFAULT_ROUTING_CONFIDENCE,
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
/** A label name: anything but the separators, at most 80 characters. */
const LABEL = /^[^=,\n]{1,80}$/;
/** A workspace: its URL key (`acme` in linear.app/acme) or its organization id. */
const WORKSPACE = /^[A-Za-z0-9_-]{1,80}$/;

/** One `projectMap` entry: a team, optionally narrowed to issues with `label`, in one workspace or any. */
export interface ProjectMapEntry {
  /**
   * The workspace it is for, as written (URL key or organization id). Null: a
   * team key of every workspace, which applies only while exactly one
   * installed workspace has that team (router.ts).
   */
  workspace: string | null;
  /** Upper-cased. `*` (with a workspace, no label): that workspace's default project. */
  team: string;
  /** Compared without case; null for the team's plain entry. */
  label: string | null;
  projectId: string;
}

/**
 * An entry's key, `[workspace:]TEAM[/label]`: a workspace prefix ends at the
 * first `:` before any `/`, so a label may hold one.
 */
function splitKey(key: string) {
  const slash = key.indexOf("/");
  const head = slash < 0 ? key : key.slice(0, slash);
  const colon = head.indexOf(":");
  return {
    workspace: colon < 0 ? null : head.slice(0, colon).trim(),
    team: head.slice(colon + 1).trim(),
    label: slash < 0 ? null : key.slice(slash + 1).trim(),
  };
}

/** One entry, or null when it is not one. */
function parseEntry(entry: string): ProjectMapEntry | null {
  const [key = "", projectId, ...rest] = entry.split("=").map((part) => part.trim());
  if (rest.length > 0 || !projectId || !PROJECT_ID.test(projectId)) return null;
  const { workspace, team, label } = splitKey(key);
  const isDefault = team === "*" && workspace !== null && label === null;
  if (!isDefault && !TEAM_KEY.test(team)) return null;
  if (workspace !== null && !WORKSPACE.test(workspace)) return null;
  if (label !== null && !LABEL.test(label)) return null;
  return { workspace, team: team.toUpperCase(), label, projectId };
}

/** Parses `projectMap` into its entries, in the order written. */
export function parseProjectMap(
  value: string,
): { ok: true; entries: ProjectMapEntry[] } | { ok: false; error: string } {
  const entries: ProjectMapEntry[] = [];
  for (const raw of value.split(/[\n,]/)) {
    const entry = raw.trim();
    if (entry === "") continue;
    const parsed = parseEntry(entry);
    if (parsed === null) {
      return {
        ok: false,
        error: `"${entry.slice(0, 60)}" is not [workspace:]TEAM=projectId, [workspace:]TEAM/label=projectId or workspace:*=projectId`,
      };
    }
    entries.push(parsed);
  }
  return { ok: true, entries };
}

/** The workspace a session belongs to, as `projectMap` entries name it. */
export interface RouteScope {
  organizationId: string;
  urlKey: string;
}

/** Whether `entry` names `scope`'s workspace (by URL key, without case, or organization id). */
export const namesWorkspace = (entry: ProjectMapEntry, scope: RouteScope) =>
  entry.workspace !== null &&
  (entry.workspace.toLowerCase() === scope.urlKey.toLowerCase() ||
    entry.workspace === scope.organizationId);

/**
 * The `projectMap` entry for an issue: one for its team whose label the issue
 * carries, else the team's plain one; in each kind an entry naming the
 * session's workspace wins over one with none, and a later entry over an
 * earlier one. Entries with no workspace count only when `unscoped` (router.ts:
 * exactly one Linear workspace is installed). Without `scope`
 * (no workspace known), only entries with no workspace count. Labels compare
 * without case.
 */
export function mappedProject(
  settings: Pick<Settings, "projectMap">,
  teamKey: string | null,
  labels: readonly string[],
  scope: { workspace: RouteScope; unscoped: boolean } | null = null,
): ProjectMapEntry | null {
  const parsed = parseProjectMap(settings.projectMap);
  if (!parsed.ok || teamKey === null) return null;
  const team = teamKey.toUpperCase();
  const names = new Set(labels.map((name) => name.trim().toLowerCase()));
  const ofTeam = parsed.entries.filter((entry) => entry.team === team);
  const own =
    scope === null ? [] : ofTeam.filter((entry) => namesWorkspace(entry, scope.workspace));
  const shared = scope === null || scope.unscoped ? ofTeam.filter((e) => e.workspace === null) : [];
  const labelled = (entries: ProjectMapEntry[]) =>
    entries.findLast((entry) => entry.label !== null && names.has(entry.label.toLowerCase()));
  const plain = (entries: ProjectMapEntry[]) => entries.findLast((entry) => entry.label === null);
  return labelled(own) ?? labelled(shared) ?? plain(own) ?? plain(shared) ?? null;
}

/** The workspace's own default project (`workspace:*=projectId`, the last one), or null. */
export function workspaceDefault(
  settings: Pick<Settings, "projectMap">,
  scope: RouteScope,
): string | null {
  const parsed = parseProjectMap(settings.projectMap);
  if (!parsed.ok) return null;
  return (
    parsed.entries.findLast((entry) => entry.team === "*" && namesWorkspace(entry, scope))
      ?.projectId ?? null
  );
}

/**
 * Projects `projectMap` gives only to other workspaces: entries name them for
 * another workspace, and none for `scope`'s (an entry with no workspace counts
 * for it only when `unscoped`, as in `mappedProject`). A repository
 * suggestion never picks one for `scope`'s session, so a checkout routed to
 * one workspace is not offered to another.
 */
export function otherWorkspacesProjects(
  settings: Pick<Settings, "projectMap">,
  scope: RouteScope,
  unscoped: boolean,
): Set<string> {
  const parsed = parseProjectMap(settings.projectMap);
  if (!parsed.ok) return new Set();
  const allowed = new Set<string>();
  const elsewhere = new Set<string>();
  for (const entry of parsed.entries) {
    if (namesWorkspace(entry, scope) || (entry.workspace === null && unscoped)) {
      allowed.add(entry.projectId);
    } else if (entry.workspace !== null) {
      elsewhere.add(entry.projectId);
    }
  }
  return new Set([...elsewhere].filter((projectId) => !allowed.has(projectId)));
}

/**
 * `url` without its userinfo (`user:password@`), for a link Linear shows; null
 * when it is not an absolute URL. The settings refuse credentials, but bb's own
 * app URL, a value stored before that check, and thread URLs already recorded
 * on session rows are cleaned here, where they are published.
 */
export function publicUrl(url: string | null): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.username === "" && parsed.password === "") return url;
    parsed.username = "";
    parsed.password = "";
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Every http(s) URL in `text` without its userinfo: each whole URL is parsed
 * again (`publicUrl`), so a password holding a literal `@` goes entirely. One
 * that does not parse loses everything up to its last `@`.
 */
export function withoutUrlCredentials(text: string): string {
  return text.replace(
    /\bhttps?:\/\/\S+/gi,
    (url) => publicUrl(url) ?? url.replace(/^(https?:\/\/)\S*@/i, "$1"),
  );
}

/** bb's base URL as the user's browser reaches it, for links Linear shows. */
export function bbBaseUrl(settings: Settings, appUrl: string | null): string | null {
  const base = publicUrl(settings.oauthRedirectBaseUrl || appUrl);
  return base ? trimSlash(base) : null;
}
