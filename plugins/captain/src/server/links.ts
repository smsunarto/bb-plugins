import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  BROWSER_PLUGIN_ID,
  BROWSER_SESSION_ID,
  browserSessionListSchema,
  checkLinkLabel,
  checkLinkUrl,
  LINK_LABEL_COLUMNS,
  sessionIsOpen,
  stripUnsafeText,
  type BrowserSession,
  type BrowserSessionRef,
  type ItemLink,
} from "../contract/link.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { listChildren, steer } from "./crew.ts";
import { mapLimit } from "./deadline.ts";
import { Refusal, type Blocker } from "./output.ts";
import { NOTICE } from "./store.ts";
import { clip } from "./width.ts";

/**
 * The direct action an access ask or a blocker note carries: `--url` with its
 * label and browser choice, and `--browser-session`. Every rule is checked
 * before anything is written, and every failure names its fix.
 */

const SESSION_READ_DEADLINE_MS = 8_000;
/** Threads whose sessions are read at once while looking one up. */
const SESSION_READ_CONCURRENCY = 4;

export type ActionFlags = {
  url?: string | undefined;
  urlLabel?: string | undefined;
  bbBrowser?: boolean | undefined;
  browserSession?: string | undefined;
};

/** A link's label when none is given. The button shows the host beside it, so the label does not repeat it. */
export const DEFAULT_LINK_LABEL = "Open page";

/** The flags a command that takes an action reads, from its parsed options. */
export function actionFlags(options: {
  url?: string | undefined;
  "url-label"?: string | undefined;
  "bb-browser"?: boolean | undefined;
  "browser-session"?: string | undefined;
}): ActionFlags {
  return {
    url: options.url,
    urlLabel: options["url-label"],
    bbBrowser: options["bb-browser"],
    browserSession: options["browser-session"],
  };
}

/**
 * Refuse `--url` and `--browser-session` on a kind that takes none: only a
 * manual step, an access ask or a blocker note, has a page to open.
 */
export function refuseActionOn(
  flags: ActionFlags,
  kind: string,
  allowed: { kind: string; noun: string },
): void {
  if (flags.url === undefined && flags.browserSession === undefined) return;
  if (kind === allowed.kind) return;
  throw new Refusal([
    {
      reason: `only ${allowed.noun} takes --url or --browser-session; this is ${kind}`,
      fix: `pass --kind ${allowed.kind} for a step only the user can do, or put the link in --detail`,
    },
  ]);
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
      fix: "pass an https:// URL, or http://localhost:<port>/… or http://127.0.0.1:<port>/…, which opens on the device the user clicks from",
    });
  }
  let label: string | null = null;
  if (flags.urlLabel !== undefined) {
    const checked = checkLinkLabel(flags.urlLabel);
    if (checked.ok) {
      label = checked.label;
    } else {
      blockers.push({
        reason: checked.reason,
        fix: `write plain text of at most ${LINK_LABEL_COLUMNS} columns, such as "Sign in to Linear"; ${JSON.stringify(clip(stripUnsafeText(flags.urlLabel.trim()), LINK_LABEL_COLUMNS))} fits`,
      });
    }
  }
  if (!check.ok || blockers.length > 0) return { link: null, blockers };
  return {
    link: {
      url: check.url,
      label: label ?? DEFAULT_LINK_LABEL,
      bbBrowser: flags.bbBrowser === true,
    },
    blockers,
  };
}

/** One thread's browser sessions; a failed read yields none and its reason. */
async function sessionsOf(
  bb: Pick<BbPluginApi, "sdk">,
  threadId: string,
  deadlineMs = SESSION_READ_DEADLINE_MS,
  outer?: AbortSignal,
): Promise<{ sessions: BrowserSession[]; error: string | null }> {
  try {
    const timeout = AbortSignal.timeout(deadlineMs);
    const sessions = await bb.sdk.plugins.callRpc({
      pluginId: BROWSER_PLUGIN_ID,
      method: "list",
      input: { threadId },
      outputSchema: browserSessionListSchema,
      signal: outer === undefined ? timeout : AbortSignal.any([outer, timeout]),
    });
    return { sessions, error: null };
  } catch (error) {
    return { sessions: [], error: (error as Error).message };
  }
}

/** Bound on each thread's session read for the banner, which waits on it. */
const BANNER_SESSION_DEADLINE_MS = 3_000;

/** A thread's open sessions: the one the banner offers, and every open id. */
export type ThreadSessions = { best: BrowserSessionRef; open: ReadonlySet<string> };

/**
 * The open sessions each thread owns, for the banner to offer on its own: a
 * desktop one first, which the user can type into. Threads are read a few at
 * a time; a thread whose read fails or holds none is left out.
 */
export async function openSessionsOf(
  bb: Pick<BbPluginApi, "sdk">,
  threadIds: readonly string[],
  now: number,
  signal?: AbortSignal,
): Promise<Map<string, ThreadSessions>> {
  const found = new Map<string, ThreadSessions>();
  await mapLimit(
    [...new Set(threadIds)],
    SESSION_READ_CONCURRENCY,
    async (threadId) => {
      const { sessions } = await sessionsOf(bb, threadId, BANNER_SESSION_DEADLINE_MS, signal);
      const open = sessions.filter(
        (session) => session.threadId === threadId && sessionIsOpen(session, now),
      );
      const best = open.find((session) => session.backend === "desktop") ?? open[0];
      if (best === undefined) return;
      found.set(threadId, {
        best: sessionRef(best),
        open: new Set(open.map((session) => session.id)),
      });
    },
    signal,
  );
  return found;
}

function sessionRef(session: BrowserSession): BrowserSessionRef {
  const { id: sessionId, threadId, hostId, backend } = session;
  return { sessionId, threadId, hostId, backend };
}

/**
 * The session with this id among the threads', read a few threads at a time;
 * it stops reading once one thread holds it. `failed` is the first read error.
 */
async function findSession(
  bb: Pick<BbPluginApi, "sdk">,
  threads: readonly string[],
  sessionId: string,
): Promise<{ found: BrowserSession | undefined; failed: string | undefined }> {
  const queue = [...threads];
  let found: BrowserSession | undefined;
  let failed: string | undefined;
  const worker = async () => {
    while (found === undefined) {
      const threadId = queue.shift();
      if (threadId === undefined) return;
      const read = await sessionsOf(bb, threadId);
      failed ??= read.error ?? undefined;
      found ??= read.sessions.find((each) => each.id === sessionId && each.threadId === threadId);
    }
  };
  await Promise.all(Array.from({ length: SESSION_READ_CONCURRENCY }, worker));
  return { found, failed };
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
  const { found, failed } = await findSession(bb, threads, sessionId);
  if (found === undefined) {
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
  if (!sessionIsOpen(found, now)) {
    throw new Refusal([
      {
        reason: `browser session ${sessionId} has ${found.state === "ready" ? "expired" : found.state}`,
        fix: "have its thread open a new session and pass the new id",
      },
    ]);
  }
  return sessionRef(found);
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

/** Bound on everything `askToReopen` reads before it steers. */
const REOPEN_READ_DEADLINE_MS = 8_000;

/**
 * Ask the crew thread that owned an ended browser session to open a new one,
 * once per session: the user's banner button. Only a registered Captain's
 * crew thread is told, and only about its own session once it has ended; the
 * Captain's own sessions are its own to reopen.
 */
export async function askToReopen(
  deps: Pick<CommandDeps, "bb" | "store" | "now" | "registry" | "files">,
  captainId: string,
  threadId: string,
  sessionId: string,
): Promise<{ state: "sent" | "already" }> {
  const refuse = (reason: string, fix: string) => new Refusal([{ reason, fix }]);
  if (deps.registry.get(captainId) === null) {
    throw refuse(`${captainId} is not a Captain`, "ask from a Captain thread's banner");
  }
  const key = NOTICE.reopenBrowser(sessionId);
  if (deps.store.noticeSentAt(key) !== null) return { state: "already" };
  const signal = AbortSignal.timeout(REOPEN_READ_DEADLINE_MS);
  const crew = await listChildren(deps.bb, captainId, false, signal);
  if (!crew.some((thread) => thread.id === threadId)) {
    throw refuse(
      `${threadId} is not a crew thread of this Captain`,
      "reopen the session from the thread that opened it",
    );
  }
  const read = await sessionsOf(deps.bb, threadId, SESSION_READ_DEADLINE_MS, signal);
  if (read.error !== null) {
    throw refuse(`browser sessions could not be read: ${read.error}`, "try again in a moment");
  }
  const session = read.sessions.find((each) => each.id === sessionId && each.threadId === threadId);
  if (session === undefined) {
    throw refuse(
      `${threadId} holds no browser session ${sessionId}`,
      "ask the thread that opened it",
    );
  }
  if (sessionIsOpen(session, deps.now())) {
    throw refuse(`browser session ${sessionId} is still open`, "open it from the banner instead");
  }
  // Claimed before the steer, so two clicks at once send one message.
  const at = deps.now();
  if (!deps.store.claimNotice(key, at)) return { state: "already" };
  try {
    await steer(
      deps.bb,
      threadId,
      deps.files.read("reopen-browser", { session: sessionId }),
      captainId,
    );
  } catch (error) {
    deps.store.releaseNotice(key, at);
    throw error;
  }
  return { state: "sent" };
}

/** The CLI options every command that takes an action declares. */
export const ACTION_OPTIONS = {
  url: {
    type: "string",
    placeholder: "https-url",
    description:
      "The page the user acts on, shown as the item's primary button: https://, or http:// on localhost or 127.0.0.1 only, which opens on the device the user clicks from",
  },
  "url-label": {
    type: "string",
    placeholder: "label",
    description: `The button's label, plain text of at most ${LINK_LABEL_COLUMNS} columns, such as "Sign in to Linear"; default "${DEFAULT_LINK_LABEL}". The button shows the link's host beside it`,
  },
  "bb-browser": {
    type: "boolean",
    description:
      "Hand --url to bb, which opens it in bb's Browser only when the user's bb opens links there, and otherwise in their default browser. For a step that must happen in bb's Browser, pass a crew --browser-session opened with --backend desktop",
  },
  "browser-session": {
    type: "string",
    placeholder: "id",
    description:
      "A browser-automation session the Captain or its crew opened for the user to act in (--backend desktop for a step they type into); the banner opens it beside the Captain while it is open",
  },
} as const;
