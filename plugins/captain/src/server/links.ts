import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  BROWSER_SESSION_ID,
  checkLinkUrl,
  LINK_LABEL_COLUMNS,
  type BrowserSessionRef,
  type ItemLink,
} from "../contract/link.ts";
import { listChildren } from "./crew.ts";
import { Refusal, type Blocker } from "./output.ts";
import { clip, displayWidth } from "./width.ts";

/**
 * The direct action an access ask or a blocker note carries: `--url` with its
 * label and browser choice, and `--browser-session`. Every rule is checked
 * before anything is written, and every failure names its fix.
 */

/** The plugin that owns browser sessions, and its read of a thread's sessions. */
export const BROWSER_PLUGIN_ID = "browser-automation";
const SESSION_READ_DEADLINE_MS = 8_000;

const sessionSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  hostId: z.string(),
  backend: z.enum(["desktop", "local"]),
  state: z.enum(["ready", "stopped", "closed"]),
  expiresAt: z.number(),
});
const sessionListSchema = z.array(sessionSchema);

export type ActionFlags = {
  url?: string | undefined;
  urlLabel?: string | undefined;
  bbBrowser?: boolean | undefined;
  browserSession?: string | undefined;
};

/** A label for a link with none given: `Open <host>`, clipped to fit a button. */
export function defaultLinkLabel(host: string): string {
  const label = `Open ${host.replace(/^www\./u, "")}`;
  return displayWidth(label) <= LINK_LABEL_COLUMNS ? label : "Open link";
}

/** `--url`, `--url-label` and `--bb-browser` as a link, or the blockers to it. */
export function parseLink(flags: ActionFlags): { link: ItemLink | null; blockers: Blocker[] } {
  const blockers: Blocker[] = [];
  if (flags.url === undefined) {
    if (flags.urlLabel !== undefined) {
      blockers.push({ reason: "--url-label names a link's button", fix: "pass --url <https-url>" });
    }
    if (flags.bbBrowser === true) {
      blockers.push({ reason: "--bb-browser opens a link", fix: "pass --url <https-url>" });
    }
    return { link: null, blockers };
  }
  const check = checkLinkUrl(flags.url);
  if (!check.ok) {
    blockers.push({
      reason: `--url refused: ${check.reason}`,
      fix: "pass an https:// URL, or http://localhost:<port>/… or http://127.0.0.1:<port>/… for this machine",
    });
  }
  let label: string | null = null;
  if (flags.urlLabel !== undefined) {
    const text = flags.urlLabel.trim();
    const columns = displayWidth(text);
    if (text === "" || /[\r\n]/u.test(text) || columns > LINK_LABEL_COLUMNS) {
      blockers.push({
        reason: `--url-label is one line of 1 to ${LINK_LABEL_COLUMNS} columns (this is ${columns})`,
        fix: `shorten it, such as "Sign in to Linear"; it is ${JSON.stringify(clip(text, LINK_LABEL_COLUMNS))} cut to fit`,
      });
    } else {
      label = text;
    }
  }
  if (!check.ok || blockers.length > 0) return { link: null, blockers };
  return {
    link: {
      url: check.url,
      label: label ?? defaultLinkLabel(check.host),
      bbBrowser: flags.bbBrowser === true,
    },
    blockers,
  };
}

/** One thread's open browser sessions; a failed read yields none and its reason. */
async function sessionsOf(
  bb: Pick<BbPluginApi, "sdk">,
  threadId: string,
): Promise<{ sessions: z.infer<typeof sessionSchema>[]; error: string | null }> {
  try {
    const sessions = await bb.sdk.plugins.callRpc({
      pluginId: BROWSER_PLUGIN_ID,
      method: "list",
      input: { threadId },
      outputSchema: sessionListSchema,
      signal: AbortSignal.timeout(SESSION_READ_DEADLINE_MS),
    });
    return { sessions, error: null };
  } catch (error) {
    return { sessions: [], error: (error as Error).message };
  }
}

/**
 * The browser-automation session `--browser-session` names, looked up among
 * the Captain's own sessions and its crew's. Only an open (`ready`) session
 * resolves; any other outcome is a refusal that says why.
 */
export async function resolveBrowserSession(
  bb: Pick<BbPluginApi, "sdk">,
  captainId: string,
  raw: string,
  now: number,
): Promise<BrowserSessionRef> {
  const sessionId = raw.trim().toLowerCase();
  if (!BROWSER_SESSION_ID.test(sessionId)) {
    throw new Refusal([
      {
        reason: `${JSON.stringify(raw.slice(0, 64))} is not a browser-automation session id`,
        fix: "pass the id bb browser-automation open printed, such as 0f8e…-…",
      },
    ]);
  }
  const crew = await listChildren(bb, captainId, false).catch(() => []);
  const threads = [captainId, ...crew.map((thread) => thread.id)];
  const reads = await Promise.all(threads.map((threadId) => sessionsOf(bb, threadId)));
  const found = reads.flatMap((read) => read.sessions).find((each) => each.id === sessionId);
  if (found === undefined) {
    const failed = reads.find((read) => read.error !== null)?.error;
    throw new Refusal([
      {
        reason:
          failed === undefined
            ? `no open browser session ${sessionId} in this Captain's thread or its crew's`
            : `browser sessions could not be read: ${failed}`,
        fix:
          failed === undefined
            ? "open it with bb browser-automation open in the crew thread, then pass the id it printed"
            : "check that the browser-automation plugin is enabled, then rerun",
      },
    ]);
  }
  if (found.state !== "ready" || found.expiresAt <= now) {
    throw new Refusal([
      {
        reason: `browser session ${sessionId} has ${found.state === "ready" ? "expired" : found.state}`,
        fix: "have its thread open a new session and pass the new id",
      },
    ]);
  }
  return {
    sessionId: found.id,
    threadId: found.threadId,
    hostId: found.hostId,
    backend: found.backend,
  };
}

/**
 * The link and browser session a command's flags give, or a refusal naming
 * every blocker. Looks a session up only once the link checks passed.
 */
export async function parseAction(
  bb: Pick<BbPluginApi, "sdk">,
  captainId: string,
  flags: ActionFlags,
  now: number,
): Promise<{ link: ItemLink | null; browser: BrowserSessionRef | null }> {
  const { link, blockers } = parseLink(flags);
  if (blockers.length > 0) throw new Refusal(blockers);
  const browser =
    flags.browserSession === undefined
      ? null
      : await resolveBrowserSession(bb, captainId, flags.browserSession, now);
  return { link, browser };
}

/** The CLI options every command that takes an action declares. */
export const ACTION_OPTIONS = {
  url: {
    type: "string",
    placeholder: "https-url",
    description:
      "The page the user acts on, shown as the item's primary button: https://, or http:// on localhost or 127.0.0.1 only",
  },
  "url-label": {
    type: "string",
    placeholder: "label",
    description: `The button's label, ≤${LINK_LABEL_COLUMNS} columns, such as "Sign in to Linear"; default "Open <host>"`,
  },
  "bb-browser": {
    type: "boolean",
    description:
      "Open --url in bb's in-app Browser where the user's bb has one (and its link setting allows); otherwise their default browser opens it",
  },
  "browser-session": {
    type: "string",
    placeholder: "id",
    description:
      "A browser-automation session the Captain or its crew opened for the user to act in (--backend desktop for a step they type into); the banner opens it beside the Captain",
  },
} as const;
