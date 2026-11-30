/**
 * The direct action an access ask or a blocker note carries for a manual
 * step: a link to open, and the browser-automation session the user acts in.
 * Pure, so the CLI, the RPC schema and the banner check a link the same way.
 */

/** A link's button label is at most this many columns (wide characters count 2). */
export const LINK_LABEL_COLUMNS = 24;
/** The longest URL a link may carry. */
export const LINK_URL_MAX = 2048;

/** Hosts an `http:` link may name: this machine's own servers only. */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1"]);

export type ItemLink = {
  /** Normalized `href`: `https:`, or `http:` on localhost or 127.0.0.1. */
  url: string;
  /** The button label, ≤ `LINK_LABEL_COLUMNS` columns. */
  label: string;
  /** Open it in bb's in-app Browser where this client has one; else the default browser. */
  bbBrowser: boolean;
};

/** A browser-automation session a crew or Captain thread opened for the user to act in. */
export type BrowserSessionRef = {
  sessionId: string;
  /** The thread that owns the session; its tab and preview belong to it. */
  threadId: string;
  hostId: string;
  /** `desktop` is a bb Browser tab; `local` is headless Chrome with a live preview. */
  backend: "desktop" | "local";
};

export const BROWSER_SESSION_ID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export type LinkCheck = { ok: true; url: string; host: string } | { ok: false; reason: string };

/**
 * Whether `raw` may be a banner link: an absolute `https:` URL, or `http:` on
 * localhost or 127.0.0.1, with no user name or password and no whitespace or
 * control characters. The result's `url` is the normalized `href`.
 */
export function checkLinkUrl(raw: string): LinkCheck {
  const text = raw.trim();
  if (text === "") return { ok: false, reason: "the URL is empty" };
  if (text.length > LINK_URL_MAX) {
    return { ok: false, reason: `the URL is over ${LINK_URL_MAX} characters` };
  }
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
  if (url.protocol === "https:") {
    if (url.hostname === "") return { ok: false, reason: "the URL names no host" };
    return { ok: true, url: url.href, host: url.host };
  }
  if (url.protocol === "http:") {
    if (LOOPBACK_HOSTS.has(url.hostname)) return { ok: true, url: url.href, host: url.host };
    return {
      ok: false,
      reason: `http: is allowed only on localhost or 127.0.0.1, not ${url.hostname}`,
    };
  }
  return { ok: false, reason: `${url.protocol.replace(/:$/u, "")}: links are not allowed` };
}

/** The host a link opens, for the banner to show beside its button; null for a bad URL. */
export function linkHost(raw: string): string | null {
  const check = checkLinkUrl(raw);
  return check.ok ? check.host : null;
}
