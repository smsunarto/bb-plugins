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

// Authorization fields. Quotes may be escaped, as in JSON inside a string.
const Q = `\\\\?["']`;
/** `["authorization", "<value>"]`, as `Array.from(headers)` serializes. */
const ENTRY = new RegExp(`(\\[\\s*${Q}authorization${Q}\\s*,\\s*${Q})[^"'\\\\]*`, "gi");
/** `"authorization": "<value>"`. */
const PAIR = new RegExp(`(${Q}authorization${Q}\\s*:\\s*${Q})[^"'\\\\]*`, "gi");
/** `Authorization: <scheme> <value>` to the end of the line or the closing quote. */
const HEADER = /(\bauthorization\s*:\s*["']?)[^\r\n"'\\]+/gi;
/** `authorization=<value>` in a query or form. */
const PARAM = /(\bauthorization=)[^\s&"'\\]+/gi;

export function redactInbound(text: string, known: readonly string[] = []): string {
  let out = text;
  for (const secret of known) {
    if (secret.length >= 8) out = out.split(secret).join("[redacted]");
  }
  return out
    .replace(ENTRY, "$1[redacted]")
    .replace(PAIR, "$1[redacted]")
    .replace(HEADER, "$1[redacted]")
    .replace(PARAM, "$1[redacted]")
    .replace(PREFIXED, "[redacted]")
    .replace(JWT, "[redacted]");
}
