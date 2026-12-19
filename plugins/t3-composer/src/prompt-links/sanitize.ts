export const MAX_PROMPT_LINK_LENGTH = 8_000;
const MAX_METADATA_LENGTH = 256;

/**
 * Invisible/zero-width, bidi override/isolate, BOM, and Unicode tag characters
 * that can hide prompt-injection instructions in shared links.
 */
const INVISIBLE_CHAR_REGEX = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;

export interface StripInvisibleResult {
  text: string;
  strippedCount: number;
}

export function stripInvisibleChars(input: string): StripInvisibleResult {
  let strippedCount = 0;
  const text = input.replace(INVISIBLE_CHAR_REGEX, () => {
    strippedCount += 1;
    return "";
  });
  return { text, strippedCount };
}

/** Truncates to at most `maxLength` UTF-16 code units without splitting a surrogate pair. */
export function truncatePromptSafe(
  input: string,
  maxLength = MAX_PROMPT_LINK_LENGTH,
): { text: string; truncated: boolean } {
  if (input.length <= maxLength) {
    return { text: input, truncated: false };
  }
  let end = maxLength;
  const lastCode = input.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return { text: input.slice(0, end), truncated: true };
}

export interface RawPromptLinkInput {
  prompt: string;
  repo?: string | null;
  pr?: string | null;
  provider?: string | null;
  model?: string | null;
}

export interface SanitizedPromptLink {
  prompt: string;
  repo: string | null;
  pr: string | null;
  provider: string | null;
  model: string | null;
  strippedCount: number;
  truncated: boolean;
}

function sanitizeOptionalField(raw: string | null | undefined): {
  value: string | null;
  strippedCount: number;
} {
  if (typeof raw !== "string") return { value: null, strippedCount: 0 };
  const stripped = stripInvisibleChars(raw);
  const trimmed = stripped.text.trim();
  if (trimmed.length === 0) {
    return { value: null, strippedCount: stripped.strippedCount };
  }
  return {
    value: truncatePromptSafe(trimmed, MAX_METADATA_LENGTH).text,
    strippedCount: stripped.strippedCount,
  };
}

/**
 * Sanitizes incoming prompt link fields:
 * - Strips invisible/zero-width/bidi/Unicode-tag characters
 * - Caps prompt length at 8,000 characters
 * - Intentionally accepts only prompt, repo, pr, provider, model (never permissionMode or autoSend)
 */
export function sanitizePromptLinkPayload(raw: RawPromptLinkInput): SanitizedPromptLink {
  const promptStripped = stripInvisibleChars(raw.prompt);
  const promptTruncated = truncatePromptSafe(promptStripped.text, MAX_PROMPT_LINK_LENGTH);

  const repo = sanitizeOptionalField(raw.repo);
  const pr = sanitizeOptionalField(raw.pr);
  const provider = sanitizeOptionalField(raw.provider);
  const model = sanitizeOptionalField(raw.model);

  return {
    prompt: promptTruncated.text,
    repo: repo.value,
    pr: pr.value,
    provider: provider.value,
    model: model.value,
    strippedCount:
      promptStripped.strippedCount +
      repo.strippedCount +
      pr.strippedCount +
      provider.strippedCount +
      model.strippedCount,
    truncated: promptTruncated.truncated,
  };
}
