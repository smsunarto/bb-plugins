/**
 * Pure secret-detection engine for pasted text (mirror of
 * `plugins/scott-secrets/src/shared/secret-detect.ts`, since plugins do not
 * import each other).
 *
 * Parses text line-by-line (bare tokens, `NAME=value`, or `export NAME=value`),
 * recognizes high-confidence provider secret formats and secret-named env assignments,
 * skips public env prefixes (`VITE_*`, `NEXT_PUBLIC_*`, `PUBLIC_*`, `REACT_APP_*`)
 * and prose lines, and produces masked previews and smart default variable names.
 *
 * Security invariant: never log or embed raw secret values in diagnostics.
 */

export const SECRET_VARIABLE_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/u;
export const SECRET_VALUE_MAX_CHARS = 16 * 1024;

export const PUBLIC_ENV_PREFIXES = ["VITE_", "NEXT_PUBLIC_", "PUBLIC_", "REACT_APP_"] as const;

export interface KnownTokenMatch {
  readonly defaultName: string;
  readonly provider: string;
  readonly prefix: string;
}

export interface DetectedSecret {
  /** Suggested or parsed variable name (unique for bare tokens within a paste). */
  readonly name: string;
  /** Explicit variable name from an assignment, or null for bare tokens. */
  readonly originalName: string | null;
  /** Raw secret value (kept in memory only; never log or persist to drafts/localStorage). */
  readonly value: string;
  /** Masked preview safe for UI display (e.g. `sk-ant-•••1234`). */
  readonly masked: string;
  /** Recognized provider label (e.g. `Anthropic`, `GitHub`), or null for generic assignments. */
  readonly provider: string | null;
  /** Whether this came from `NAME=value` / `export NAME=value` or a bare token line. */
  readonly source: "assignment" | "bare";
  /** Original line text without trailing line break, preserved for explicit "Paste as is". */
  readonly rawLine: string;
}

export interface SecretDetectionResult {
  readonly secrets: readonly DetectedSecret[];
  /** Non-secret lines left intact. Empty string when every line was a secret (or blank between secrets). */
  readonly remainingText: string;
  readonly hasSecrets: boolean;
}

interface TokenPattern {
  readonly pattern: RegExp;
  readonly defaultName: string;
  readonly provider: string;
  readonly prefix: (token: string) => string;
}

/**
 * Ordered from most specific prefix to least specific so `sk-ant-` and `sk-or-`
 * match before generic OpenAI `sk-`.
 */
const KNOWN_TOKEN_PATTERNS: readonly TokenPattern[] = [
  {
    pattern: /^sk-ant-[A-Za-z0-9_-]{12,}$/u,
    defaultName: "ANTHROPIC_API_KEY",
    provider: "Anthropic",
    prefix: () => "sk-ant-",
  },
  {
    pattern: /^sk-or-(?:v1-)?[A-Za-z0-9_-]{12,}$/u,
    defaultName: "OPENROUTER_API_KEY",
    provider: "OpenRouter",
    prefix: (token) => (token.startsWith("sk-or-v1-") ? "sk-or-v1-" : "sk-or-"),
  },
  {
    pattern: /^sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{16,}$/u,
    defaultName: "OPENAI_API_KEY",
    provider: "OpenAI",
    prefix: (token) => {
      if (token.startsWith("sk-proj-")) return "sk-proj-";
      if (token.startsWith("sk-svcacct-")) return "sk-svcacct-";
      return "sk-admin-";
    },
  },
  {
    pattern: /^sk-[A-Za-z0-9_-]{20,}$/u,
    defaultName: "OPENAI_API_KEY",
    provider: "OpenAI",
    prefix: () => "sk-",
  },
  {
    pattern: /^github_pat_[A-Za-z0-9_]{20,}$/u,
    defaultName: "GITHUB_TOKEN",
    provider: "GitHub",
    prefix: () => "github_pat_",
  },
  {
    pattern: /^gh[pous]_[A-Za-z0-9]{20,}$/u,
    defaultName: "GITHUB_TOKEN",
    provider: "GitHub",
    prefix: (token) => token.slice(0, 4),
  },
  {
    pattern: /^sk_live_[A-Za-z0-9]{16,}$/u,
    defaultName: "STRIPE_SECRET_KEY",
    provider: "Stripe",
    prefix: () => "sk_live_",
  },
  {
    pattern: /^rk_live_[A-Za-z0-9]{16,}$/u,
    defaultName: "STRIPE_RESTRICTED_KEY",
    provider: "Stripe",
    prefix: () => "rk_live_",
  },
  {
    pattern: /^(?:AKIA|ASIA)[0-9A-Z]{16}$/u,
    defaultName: "AWS_ACCESS_KEY_ID",
    provider: "AWS",
    prefix: (token) => token.slice(0, 4),
  },
  {
    pattern: /^lin_api_[A-Za-z0-9]{20,}$/u,
    defaultName: "LINEAR_API_KEY",
    provider: "Linear",
    prefix: () => "lin_api_",
  },
  {
    pattern: /^xoxb-[A-Za-z0-9-]{16,}$/u,
    defaultName: "SLACK_BOT_TOKEN",
    provider: "Slack",
    prefix: () => "xoxb-",
  },
  {
    pattern: /^xoxp-[A-Za-z0-9-]{16,}$/u,
    defaultName: "SLACK_USER_TOKEN",
    provider: "Slack",
    prefix: () => "xoxp-",
  },
  {
    pattern: /^AIza[0-9A-Za-z_-]{28,}$/u,
    defaultName: "GOOGLE_API_KEY",
    provider: "Google",
    prefix: () => "AIza",
  },
];

const SECRET_NAME_SUFFIX_REGEX = /(?:^|_)(?:API_KEY|SECRET(?:_KEY)?|TOKEN|PASSWORD|PRIVATE_KEY)$/iu;

const ASSIGNMENT_LINE_REGEX = /^(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]*)[ \t]*=[ \t]*(.+)$/u;

const PLACEHOLDER_LITERALS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "none",
  "empty",
  "changeme",
  "change_me",
  "change-me",
  "placeholder",
  "example",
  "your_api_key",
  "your-api-key",
  "your_secret",
  "your-secret",
  "your_token",
  "your-token",
  "your_password",
  "your-password",
  "replace_me",
  "replace-me",
  "insert_key_here",
  "todo",
  "redacted",
]);

export function isValidSecretVariableName(name: string): boolean {
  return SECRET_VARIABLE_NAME_REGEX.test(name);
}

export function isPublicEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  return PUBLIC_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function isSecretVariableName(name: string): boolean {
  if (!isValidSecretVariableName(name) || isPublicEnvName(name)) return false;
  return SECRET_NAME_SUFFIX_REGEX.test(name);
}

function isSingleLineValidValue(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= SECRET_VALUE_MAX_CHARS &&
    !value.includes("\0") &&
    !value.includes("\r") &&
    !value.includes("\n")
  );
}

function isPlaceholderValue(value: string): boolean {
  if (value.length < 6) return true;
  if (value.includes("...") || value.includes("•••")) return true;
  if (/^[xX*•._-]+$/u.test(value)) return true;
  if (
    /^<[^>]+>$/u.test(value) ||
    /^\$\{[^}]+\}$/u.test(value) ||
    /^\$[A-Za-z_][A-Za-z0-9_]*$/u.test(value)
  ) {
    return true;
  }
  return PLACEHOLDER_LITERALS.has(value.toLowerCase());
}

export function detectKnownSecretToken(token: string): KnownTokenMatch | null {
  if (!isSingleLineValidValue(token) || /\s/u.test(token)) return null;
  if (token.includes("...") || token.includes("•••")) return null;
  for (const entry of KNOWN_TOKEN_PATTERNS) {
    if (entry.pattern.test(token)) {
      return {
        defaultName: entry.defaultName,
        provider: entry.provider,
        prefix: entry.prefix(token),
      };
    }
  }
  return null;
}

export function maskSecretValue(value: string): string {
  const known = detectKnownSecretToken(value);
  if (known && value.length >= known.prefix.length + 6) {
    return `${known.prefix}•••${value.slice(-4)}`;
  }
  if (value.length >= 10) {
    return `${value.slice(0, 3)}•••${value.slice(-4)}`;
  }
  if (value.length >= 6) {
    return `•••${value.slice(-4)}`;
  }
  return "••••";
}

export function suggestUniqueVariableName(
  baseName: string,
  takenNames: ReadonlySet<string>,
): string {
  if (!takenNames.has(baseName)) return baseName;
  let suffix = 2;
  while (takenNames.has(`${baseName}_${suffix}`)) {
    suffix += 1;
  }
  return `${baseName}_${suffix}`;
}

interface ParsedAssignment {
  readonly name: string;
  readonly value: string;
  readonly quoted: boolean;
}

function parseAssignmentLine(trimmedLine: string): ParsedAssignment | null {
  const match = ASSIGNMENT_LINE_REGEX.exec(trimmedLine);
  if (!match) return null;
  const name = match[1];
  const rawRest = match[2]?.trim() ?? "";
  if (!name || rawRest.length === 0) return null;

  if (
    (rawRest.startsWith('"') && rawRest.endsWith('"') && rawRest.length >= 2) ||
    (rawRest.startsWith("'") && rawRest.endsWith("'") && rawRest.length >= 2)
  ) {
    return { name, value: rawRest.slice(1, -1), quoted: true };
  }

  const withoutComment = rawRest.replace(/[ \t]+#.*$/u, "").trim();
  if (withoutComment.length === 0) return null;
  return { name, value: withoutComment, quoted: false };
}

interface DetectionContext {
  readonly takenNames: Set<string>;
  readonly seenExactAssignments: Set<string>;
  readonly seenBareValues: Set<string>;
}

type LineOutcome =
  | { readonly kind: "keep" }
  | { readonly kind: "duplicate" }
  | { readonly kind: "secret"; readonly secret: DetectedSecret };

function detectAssignmentSecret(
  line: string,
  assignment: ParsedAssignment,
  ctx: DetectionContext,
): LineOutcome {
  if (isPublicEnvName(assignment.name)) return { kind: "keep" };
  if (!isSingleLineValidValue(assignment.value)) return { kind: "keep" };

  const known = detectKnownSecretToken(assignment.value);
  const nameMatched =
    known === null &&
    isSecretVariableName(assignment.name) &&
    (assignment.quoted || !/\s/u.test(assignment.value)) &&
    !isPlaceholderValue(assignment.value);
  if (known === null && !nameMatched) return { kind: "keep" };

  const dedupeKey = `${assignment.name}\0${assignment.value}`;
  if (ctx.seenExactAssignments.has(dedupeKey)) return { kind: "duplicate" };

  ctx.seenExactAssignments.add(dedupeKey);
  ctx.seenBareValues.add(assignment.value);
  ctx.takenNames.add(assignment.name);
  return {
    kind: "secret",
    secret: {
      name: assignment.name,
      originalName: assignment.name,
      value: assignment.value,
      masked: maskSecretValue(assignment.value),
      provider: known?.provider ?? null,
      source: "assignment",
      rawLine: line,
    },
  };
}

function detectBareSecret(line: string, trimmed: string, ctx: DetectionContext): LineOutcome {
  if (/\s/u.test(trimmed)) return { kind: "keep" };
  const known = detectKnownSecretToken(trimmed);
  if (known === null) return { kind: "keep" };
  if (ctx.seenBareValues.has(trimmed)) return { kind: "duplicate" };

  ctx.seenBareValues.add(trimmed);
  const name = suggestUniqueVariableName(known.defaultName, ctx.takenNames);
  ctx.takenNames.add(name);
  return {
    kind: "secret",
    secret: {
      name,
      originalName: null,
      value: trimmed,
      masked: maskSecretValue(trimmed),
      provider: known.provider,
      source: "bare",
      rawLine: line,
    },
  };
}

function classifyLine(line: string, ctx: DetectionContext): LineOutcome {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return { kind: "keep" };

  const assignment = parseAssignmentLine(trimmed);
  if (assignment !== null) return detectAssignmentSecret(line, assignment, ctx);
  return detectBareSecret(line, trimmed, ctx);
}

export function detectPastedSecrets(
  text: string,
  options: { readonly existingNames?: ReadonlySet<string> } = {},
): SecretDetectionResult {
  if (text.length === 0) {
    return { secrets: [], remainingText: text, hasSecrets: false };
  }

  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  const secrets: DetectedSecret[] = [];
  const remainingLines: string[] = [];
  const ctx: DetectionContext = {
    takenNames: new Set<string>(options.existingNames ?? []),
    seenExactAssignments: new Set<string>(),
    seenBareValues: new Set<string>(),
  };

  for (const line of lines) {
    const outcome = classifyLine(line, ctx);
    if (outcome.kind === "secret") secrets.push(outcome.secret);
    else if (outcome.kind === "keep") remainingLines.push(line);
  }

  if (secrets.length === 0) {
    return { secrets: [], remainingText: text, hasSecrets: false };
  }

  const hasNonBlankRemaining = remainingLines.some((line) => line.trim().length > 0);
  const remainingText = hasNonBlankRemaining
    ? remainingLines
        .join("\n")
        .replace(/^\n+/u, "")
        .replace(/\n+$/u, "")
        .replace(/\n{3,}/gu, "\n\n")
    : "";

  return { secrets, remainingText, hasSecrets: true };
}
