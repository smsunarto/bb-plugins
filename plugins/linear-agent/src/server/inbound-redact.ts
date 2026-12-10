/**
 * Best-effort redaction of what comes from Linear into bb: issue reads and
 * tool results, the stored or shown issue title, and a new thread's first
 * prompt. It is rule-based, so it redacts only:
 *
 * 1. Tokens with a well-known prefix (GitHub, Slack, OpenAI-style `sk-`,
 *    Stripe live keys, Linear, AWS key ids) and JWTs.
 * 2. The values in `known`: the plugin's own secrets and tokens.
 * 3. The whole value of a field named Authorization, at any length: a header
 *    line, a JSON or object pair, a header entry list (`Array.from(headers)`),
 *    and `authorization=` in query or form text.
 *
 * Prose such as "basic pagination" or "rotate the API token" is left alone,
 * and so is a credential no rule recognizes. What bb sends to Linear goes
 * through activities.ts `redact`, which this does not change.
 */

const PREFIXED = new RegExp(
  [
    "gh[pousr]_[A-Za-z0-9]{20,}",
    "github_pat_[A-Za-z0-9_]{20,}",
    "xox[abprs]-[A-Za-z0-9-]{10,}",
    "sk-[A-Za-z0-9_-]{16,}",
    "sk_live_[A-Za-z0-9]{16,}",
    "rk_live_[A-Za-z0-9]{16,}",
    "lin_api_[A-Za-z0-9]{16,}",
    "lin_oauth_[A-Za-z0-9]{16,}",
    "AKIA[0-9A-Z]{16}",
  ]
    .map((source) => `\\b${source}\\b`)
    .join("|"),
  "g",
);

/** Three base64url segments, the first a JSON header (`eyJ`). */
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;

/**
 * The field name as a whole word: at the start of a line or after a character
 * that cannot be part of a name, so `Requires-Authorization` is another field.
 * `Proxy-Authorization` carries the same credential, so it counts.
 */
const NAME = "(^|[^A-Za-z0-9_-])((?:proxy-)?authorization)";

/** `Authorization: <value>`, the value to the end of its own line. */
const HEADER = new RegExp(`${NAME}([ \\t]*:)([ \\t]*)([^\\r\\n]*)`, "gim");
/** `authorization=` followed by a quoted value, or an unquoted one up to `&` or whitespace. */
const PARAM = new RegExp(
  `${NAME}(=)("(?:[^"\\\\]|\\\\.)*"?|'(?:[^'\\\\]|\\\\.)*'?|[^\\s&]*)`,
  "gim",
);
/** `"authorization": <literal>`, quoted with " or ' and possibly escaped (JSON in a string). */
const PAIR = /(\\?)(["'])(?:proxy-)?authorization\1\2[ \t]*:[ \t]*/gi;
/** `["authorization", <literal>`, as `JSON.stringify(Array.from(headers))` prints it. */
const ENTRY = /\[[ \t\r\n]*(\\?)(["'])(?:proxy-)?authorization\1\2[ \t\r\n]*,[ \t\r\n]*/gi;

/** The literal opening at `from`: its quote, and whether it is escaped (`\"`, JSON inside a JSON string). */
function opening(text: string, from: number): { quote: string; escaped: boolean } | null {
  if (text[from] === "\\") return text[from + 1] === '"' ? { quote: '"', escaped: true } : null;
  const quote = text[from];
  return quote === '"' || quote === "'" ? { quote, escaped: false } : null;
}

/**
 * The literal's next character from `pos`. Inside an escaped literal its
 * characters are escaped once more, so `\\` reads as a backslash and `\"` as
 * a quote; a bare quote there ends the outer string (`char` null).
 */
function nextChar(
  text: string,
  pos: number,
  escaped: boolean,
): { char: string | null; pos: number } {
  const char = text[pos]!;
  if (!escaped) return { char, pos: pos + 1 };
  if (char === '"') return { char: null, pos };
  if (char !== "\\") return { char, pos: pos + 1 };
  const next = text[pos + 1];
  return { char: next === "\\" || next === '"' ? next : "x", pos: pos + 2 };
}

/**
 * Where the string literal opening at `from` ends (past its closing quote),
 * and how it opened; null when `from` opens none. The literal's own escapes
 * (`\"`, `\\`) are honoured. Unterminated: the end of the text.
 */
function literalEnd(text: string, from: number): { end: number; open: string } | null {
  const open = opening(text, from);
  if (open === null) return null;
  const delimiter = open.escaped ? '\\"' : open.quote;
  let pos = from + delimiter.length;
  let inEscape = false;
  while (pos < text.length) {
    const read = nextChar(text, pos, open.escaped);
    if (read.char === null) return { end: read.pos, open: delimiter };
    pos = read.pos;
    if (inEscape) inEscape = false;
    else if (read.char === "\\") inEscape = true;
    else if (read.char === open.quote) return { end: pos, open: delimiter };
  }
  return { end: text.length, open: delimiter };
}

/** Replaces the whole string literal after each `key` match with a redacted one. */
function redactLiterals(text: string, key: RegExp): string {
  let out = "";
  let last = 0;
  key.lastIndex = 0;
  for (let match = key.exec(text); match !== null; match = key.exec(text)) {
    const from = match.index + match[0].length;
    const literal = literalEnd(text, from);
    if (literal === null) continue;
    out += `${text.slice(last, from)}${literal.open}[redacted]${literal.open}`;
    last = literal.end;
    key.lastIndex = literal.end;
  }
  return out + text.slice(last);
}

export function redactInbound(text: string, known: readonly string[] = []): string {
  let out = text;
  // Every configured secret, whatever its length: the settings accept short ones.
  for (const secret of known) {
    if (secret.length > 0) out = out.split(secret).join("[redacted]");
  }
  out = redactLiterals(out, ENTRY);
  out = redactLiterals(out, PAIR);
  out = out.replace(
    HEADER,
    (whole, before: string, name: string, colon: string, gap: string, value: string) =>
      value.trim() === "" ? whole : `${before}${name}${colon}${gap}[redacted]`,
  );
  out = out.replace(PARAM, (whole, before: string, name: string, eq: string, value: string) => {
    if (value === "") return whole;
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
    return `${before}${name}${eq}${quote}[redacted]${quote}`;
  });
  return out.replace(PREFIXED, "[redacted]").replace(JWT, "[redacted]");
}
