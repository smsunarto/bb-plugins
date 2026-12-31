import { Effect } from "effect";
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
} from "../core/link.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { listChildren, steer } from "./crew.ts";
import { call, toItsEnd, within } from "./effects.ts";
import { Refusal, refusal, refuseWith, type Blocker } from "./output.ts";
import { NOTICE } from "./store.ts";
import { clip } from "../core/width.ts";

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
export const actionFlags = (options: {
  url?: string;
  "url-label"?: string;
  "bb-browser"?: boolean;
  "browser-session"?: string;
}): ActionFlags => ({
  url: options.url,
  urlLabel: options["url-label"],
  bbBrowser: options["bb-browser"],
  browserSession: options["browser-session"],
});

/**
 * Refuse `--url` and `--browser-session` on a kind that takes none: only a
 * manual step, an access ask or a blocker note, has a page to open.
 */
export function refuseActionOn(
  flags: ActionFlags,
  kind: string,
  allowed: { kind: string; noun: string },
): void {
  if ((flags.url === undefined && flags.browserSession === undefined) || kind === allowed.kind)
    return;
  refuseWith(
    `only ${allowed.noun} takes --url or --browser-session; this is ${kind}`,
    `pass --kind ${allowed.kind} for a step only the user can do, or put the link in --detail`,
  );
}

/** `--url`, `--url-label` and `--bb-browser` as a link, or the blockers to it. */
export function parseLink(flags: ActionFlags): { link: ItemLink | null; blockers: Blocker[] } {
  const blockers: Blocker[] = [];
  if (flags.url === undefined) {
    if (flags.urlLabel !== undefined)
      blockers.push({ reason: "--url-label names a link's button", fix: "pass --url <https-url>" });
    if (flags.bbBrowser === true)
      blockers.push({ reason: "--bb-browser opens a link", fix: "pass --url <https-url>" });
    return { link: null, blockers };
  }
  const check = checkLinkUrl(flags.url);
  if (!check.ok) {
    blockers.push({
      reason: `--url refused: ${check.reason}`,
      fix: "pass an https:// URL, or http://localhost:<port>/… or http://127.0.0.1:<port>/…, which opens on the device the user clicks from",
    });
  }
  const checked = flags.urlLabel === undefined ? null : checkLinkLabel(flags.urlLabel);
  if (checked && !checked.ok) {
    blockers.push({
      reason: checked.reason,
      fix: `write plain text of at most ${LINK_LABEL_COLUMNS} columns, such as "Sign in to Linear"; ${JSON.stringify(clip(stripUnsafeText(flags.urlLabel!.trim()), LINK_LABEL_COLUMNS))} fits`,
    });
  }
  if (!check.ok || blockers.length > 0) return { link: null, blockers };
  return {
    link: {
      url: check.url,
      label: checked?.ok ? checked.label : DEFAULT_LINK_LABEL,
      bbBrowser: flags.bbBrowser === true,
    },
    blockers,
  };
}

/** One thread's browser sessions; a failed read yields none and its reason. */
const sessionsOf = (
  bb: Pick<BbPluginApi, "sdk">,
  threadId: string,
  deadlineMs = SESSION_READ_DEADLINE_MS,
): Effect.Effect<{ sessions: BrowserSession[]; error: string | null }> =>
  call((signal) =>
    bb.sdk.plugins.callRpc({
      pluginId: BROWSER_PLUGIN_ID,
      method: "list",
      input: { threadId },
      outputSchema: browserSessionListSchema,
      signal,
    }),
  ).pipe(
    within(deadlineMs),
    Effect.match({
      onSuccess: (sessions) => ({ sessions, error: null }),
      onFailure: (error) => ({ sessions: [], error: error.message }),
    }),
  );

/** Bound on each thread's session read for the banner, which waits on it. */
const BANNER_SESSION_DEADLINE_MS = 3_000;

/** A thread's open sessions: the one the banner offers, and every open id. */
export type ThreadSessions = { best: BrowserSessionRef; open: ReadonlySet<string> };

/**
 * The open sessions each thread owns, for the banner to offer on its own: a
 * desktop one first, which the user can type into. Threads are read a few at
 * a time; a thread whose read fails or holds none is left out.
 */
export const openSessionsOf = Effect.fnUntraced(function* (
  bb: Pick<BbPluginApi, "sdk">,
  threadIds: readonly string[],
  now: number,
) {
  const found = new Map<string, ThreadSessions>();
  yield* Effect.forEach(
    [...new Set(threadIds)],
    Effect.fnUntraced(function* (threadId) {
      const { sessions } = yield* sessionsOf(bb, threadId, BANNER_SESSION_DEADLINE_MS);
      const open = sessions.filter(
        (session) => session.threadId === threadId && sessionIsOpen(session, now),
      );
      const best = open.find((session) => session.backend === "desktop") ?? open[0];
      if (best === undefined) return;
      found.set(threadId, {
        best: sessionRef(best),
        open: new Set(open.map((session) => session.id)),
      });
    }),
    { concurrency: SESSION_READ_CONCURRENCY },
  );
  return found;
});

const sessionRef = ({ id, threadId, hostId, backend }: BrowserSession): BrowserSessionRef => ({
  sessionId: id,
  threadId,
  hostId,
  backend,
});

const findSession = Effect.fnUntraced(function* (
  bb: Pick<BbPluginApi, "sdk">,
  threads: readonly string[],
  sessionId: string,
) {
  let failed: string | undefined;
  // Failing with the session ends the reads still under way: one thread at most owns it.
  const found = yield* Effect.forEach(
    threads,
    Effect.fnUntraced(function* (threadId) {
      const read = yield* sessionsOf(bb, threadId);
      failed ??= read.error ?? undefined;
      const match = read.sessions.find(
        (each) => each.id === sessionId && each.threadId === threadId,
      );
      if (match !== undefined) return yield* Effect.fail(match);
    }),
    { concurrency: SESSION_READ_CONCURRENCY, discard: true },
  ).pipe(Effect.match({ onSuccess: () => undefined, onFailure: (match: BrowserSession) => match }));
  return { found, failed };
});

/**
 * The browser-automation session `--browser-session` names, looked up among
 * the Captain's own sessions and its crew's. Only an open (`ready`) session
 * resolves; any other outcome is a refusal that says why.
 */
export const resolveBrowserSession = Effect.fnUntraced(function* (
  bb: Pick<BbPluginApi, "sdk">,
  captainId: string,
  raw: string,
  now: number,
) {
  const sessionId = raw.trim().toLowerCase();
  if (!BROWSER_SESSION_ID.test(sessionId)) {
    return yield* refusal(
      `${JSON.stringify(raw.slice(0, 64))} is not a browser-automation session id`,
      "pass the id bb browser-automation open printed, such as 0f8e…-…",
    );
  }
  const crew = yield* listChildren(bb, captainId, false).pipe(Effect.orElseSucceed(() => []));
  const threads = [captainId, ...crew.map((thread) => thread.id)];
  const { found, failed } = yield* findSession(bb, threads, sessionId);
  if (found === undefined) {
    return yield* refusal(
      failed === undefined
        ? `no open browser session ${sessionId} in this Captain's thread or its crew's`
        : `browser sessions could not be read: ${failed}`,
      failed === undefined
        ? "open it with bb browser-automation open in the crew thread, then pass the id it printed"
        : "check that the browser-automation plugin is enabled, then rerun",
    );
  }
  if (!sessionIsOpen(found, now)) {
    return yield* refusal(
      `browser session ${sessionId} has ${found.state === "ready" ? "expired" : found.state}`,
      "have its thread open a new session and pass the new id",
    );
  }
  return sessionRef(found);
});

/**
 * The link and browser session a command's flags give, or a refusal naming
 * every blocker. Looks a session up only once the link checks passed.
 */
export const parseAction = Effect.fnUntraced(function* (
  bb: Pick<BbPluginApi, "sdk">,
  captainId: string,
  flags: ActionFlags,
  now: number,
) {
  const { link, blockers } = parseLink(flags);
  if (blockers.length > 0) return yield* Effect.fail(new Refusal(blockers));
  const browser =
    flags.browserSession === undefined
      ? null
      : yield* resolveBrowserSession(bb, captainId, flags.browserSession, now);
  return { link, browser };
});

/** Bound on everything `askToReopen` reads before it steers. */
const REOPEN_READ_DEADLINE_MS = 8_000;

/**
 * Ask the crew thread that owned an ended browser session to open a new one,
 * once per session: the user's banner button. Only a registered Captain's
 * crew thread is told, and only about its own session once it has ended; the
 * Captain's own sessions are its own to reopen.
 */
export const askToReopen = Effect.fnUntraced(function* (
  deps: Pick<CommandDeps, "bb" | "store" | "now" | "registry" | "files">,
  captainId: string,
  threadId: string,
  sessionId: string,
) {
  if (deps.registry.get(captainId) === null)
    return yield* refusal(`${captainId} is not a Captain`, "ask from a Captain thread's banner");
  const key = NOTICE.reopenBrowser(sessionId);
  if (deps.store.noticeSentAt(key) !== null) return { state: "already" as const };
  const read = yield* Effect.gen(function* () {
    const crew = yield* listChildren(deps.bb, captainId, false);
    if (!crew.some((thread) => thread.id === threadId))
      return yield* refusal(
        `${threadId} is not a crew thread of this Captain`,
        "reopen the session from the thread that opened it",
      );
    return yield* sessionsOf(deps.bb, threadId);
  }).pipe(within(REOPEN_READ_DEADLINE_MS));
  if (read.error !== null)
    return yield* refusal(
      `browser sessions could not be read: ${read.error}`,
      "try again in a moment",
    );
  const session = read.sessions.find((each) => each.id === sessionId && each.threadId === threadId);
  if (session === undefined)
    return yield* refusal(
      `${threadId} holds no browser session ${sessionId}`,
      "ask the thread that opened it",
    );
  if (sessionIsOpen(session, deps.now()))
    return yield* refusal(
      `browser session ${sessionId} is still open`,
      "open it from the banner instead",
    );
  // Claimed before the steer, so two clicks at once send one message.
  const at = deps.now();
  if (!deps.store.claimNotice(key, at)) return { state: "already" as const };
  const text = deps.files.read("reopen-browser", { session: sessionId });
  yield* toItsEnd(
    steer(deps.bb, threadId, text, captainId).pipe(
      Effect.tapError(() => Effect.sync(() => deps.store.releaseNotice(key, at))),
    ),
  );
  return { state: "sent" as const };
});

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
