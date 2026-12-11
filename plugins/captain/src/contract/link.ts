/**
 * The direct action an access ask or a blocker note carries for a manual
 * step: a link to open, and the browser-automation session the user acts in.
 * Pure, so the CLI, the RPC schema and the banner check a link the same way.
 */
import { z } from "zod";
import { displayWidth } from "../server/width.ts";

/** A link's button label is at most this many columns (wide characters count 2). */
export const LINK_LABEL_COLUMNS = 24;
/** The longest URL a link may carry, counted on its normalized `href`. */
export const LINK_URL_MAX = 2048;
/** Input longer than this is refused before parsing; the `href` check is the real one. */
const LINK_INPUT_MAX = LINK_URL_MAX * 4;

/**
 * Characters a one-line label must not hold: controls, formatting marks (a
 * bidi override reverses the text after it, a zero-width one hides), line
 * and paragraph separators, and the Hangul fillers that render blank.
 */
export const UNSAFE_TEXT_CHAR = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\u115F\u1160\u3164\uFFA0]/u;

/** `text` with every `UNSAFE_TEXT_CHAR` replaced by `replacement`. */
export function stripUnsafeText(text: string, replacement = ""): string {
  return text.replace(new RegExp(UNSAFE_TEXT_CHAR.source, "gu"), replacement);
}

/** Hosts an `http:` link may name: this machine's own servers only. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

export const threadIdSchema = z.string().regex(/^thr_[A-Za-z0-9_-]+$/u);

export const BROWSER_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** A banner link: checked again here, so no RPC reply can carry another scheme or host. */
export const itemLinkSchema = z
  .object({
    /** Normalized `href`: `https:`, or `http:` on localhost or 127.0.0.1. */
    url: z
      .string()
      .max(LINK_URL_MAX)
      .refine((url) => checkLinkUrl(url).ok, { message: "not an allowed banner link" }),
    /** The button label, ≤ `LINK_LABEL_COLUMNS` columns. */
    label: z.string().refine((label) => checkLinkLabel(label).ok, {
      message: "not plain text of 1 to 24 columns",
    }),
    /** Hand it to bb, which opens it in its Browser only when the user's bb opens links there. */
    bbBrowser: z.boolean(),
  })
  .strict();
export type ItemLink = z.infer<typeof itemLinkSchema>;

/** A browser-automation session a crew or Captain thread opened for the user to act in. */
export const browserSessionRefSchema = z
  .object({
    sessionId: z.string().regex(BROWSER_SESSION_ID),
    /** The thread that owns the session; its tab and preview belong to it. */
    threadId: threadIdSchema,
    hostId: z.string().min(1).max(160),
    /** `desktop` is a bb Browser tab; `local` is headless Chrome with a live preview. */
    backend: z.enum(["desktop", "local"]),
  })
  .strict();
export type BrowserSessionRef = z.infer<typeof browserSessionRefSchema>;

/** The plugin that owns browser sessions. */
export const BROWSER_PLUGIN_ID = "browser-automation";

/** One session as browser-automation's `list` RPC returns it, for one thread. */
export const browserSessionSchema = z.object({
  id: z.string(),
  threadId: z.string(),
  hostId: z.string(),
  backend: z.enum(["desktop", "local"]),
  state: z.enum(["ready", "stopped", "closed"]),
  expiresAt: z.number(),
});
export const browserSessionListSchema = z.array(browserSessionSchema);
export type BrowserSession = z.infer<typeof browserSessionSchema>;

/** Whether a listed session can still be acted in: open, and not past its lease. */
export function sessionIsOpen(session: BrowserSession, now: number): boolean {
  return session.state === "ready" && session.expiresAt > now;
}

export type LinkCheck = { ok: true; url: string; host: string } | { ok: false; reason: string };

/**
 * Whether `raw` may be a banner link: an absolute `https:` URL, or `http:` on
 * localhost or 127.0.0.1, with no user name or password and no whitespace or
 * control characters. The result's `url` is the normalized `href`.
 */
export function checkLinkUrl(raw: string): LinkCheck {
  const text = raw.trim();
  if (text === "") return { ok: false, reason: "the URL is empty" };
  const tooLong = { ok: false, reason: `the URL is over ${LINK_URL_MAX} characters` } as const;
  if (text.length > LINK_INPUT_MAX) return tooLong;
  if (/[\s\p{Cc}]/u.test(text)) {
    return { ok: false, reason: "the URL holds whitespace or a control character" };
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { ok: false, reason: "it is not an absolute URL" };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "the URL carries a user name or password before its host" };
  }
  // Normalizing can lengthen it: each non-ASCII character becomes up to 9 escapes.
  if (url.href.length > LINK_URL_MAX) return tooLong;
  const ok = { ok: true, url: url.href, host: url.host } as const;
  if (url.protocol === "https:") {
    if (url.hostname === "") return { ok: false, reason: "the URL names no host" };
    // `github.com.` loads the same site as `github.com`, but the banner shows
    // the host's end, so it would read as the bare TLD; an empty label is never
    // a real host.
    if (url.hostname.split(".").includes("")) {
      return { ok: false, reason: `the host ${url.hostname} has an empty label or a trailing dot` };
    }
    return ok;
  }
  if (url.protocol === "http:") {
    if (LOOPBACK_HOSTS.has(url.hostname)) return ok;
    return {
      ok: false,
      reason: `http: is allowed only on localhost or 127.0.0.1, not ${url.hostname}`,
    };
  }
  return { ok: false, reason: `${url.protocol.replace(/:$/u, "")}: links are not allowed` };
}

export type LabelCheck = { ok: true; label: string } | { ok: false; reason: string };

/**
 * Whether `raw` may be a link's button label: one line of 1 to
 * `LINK_LABEL_COLUMNS` columns, with no `UNSAFE_TEXT_CHAR`.
 */
export function checkLinkLabel(raw: string): LabelCheck {
  const label = raw.trim();
  if (UNSAFE_TEXT_CHAR.test(label)) {
    return {
      ok: false,
      reason:
        "--url-label holds a control or formatting character, a line separator or a blank filler, such as a newline or a bidi mark",
    };
  }
  const columns = displayWidth(label);
  if (label === "" || columns > LINK_LABEL_COLUMNS) {
    return {
      ok: false,
      reason: `--url-label is 1 to ${LINK_LABEL_COLUMNS} columns (this is ${columns})`,
    };
  }
  return { ok: true, label };
}
