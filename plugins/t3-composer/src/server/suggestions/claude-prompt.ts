/** What Claude is asked for a suggestion, and how its answer is read. All pure but the instruction file. */
import { instructionFiles } from "@bb-plugins/instructions";
import { Predicate } from "effect";
import type { PromptSuggestionTranscript } from "./transcript";

const DEFAULT_CLAUDE_SUGGESTION_MODEL = "haiku";
const MAX_SUGGESTION_CHARS = 200;
export const MAX_ERROR_LOG_CHARS = 300;
const PROMPT_SUGGESTION_INSTRUCTION_NAME = "prompt-suggestion";

const instructions = instructionFiles(import.meta.url);

const EMPTY_SUGGESTION_PATTERNS = [
  /^nothing\.?$/i,
  /^none\.?$/i,
  /^n\/a\.?$/i,
  /^no clear next step\.?$/i,
  /^no next step\.?$/i,
  /^delegated task\b/i,
];

const DELIMITER_TAG_PATTERN = /<\/?(?:conversation_tail|user_message|assistant_reply)\b[^>]*>/gi;
// Strip control, invisible format, and variation-selector code points while keeping whitespace
// (\t, \n, \r), ZWJ (U+200D) for joined emoji, and VS16 (U+FE0F) for emoji presentation.
const DISALLOWED_SUGGESTION_CHARS =
  /(?![\t\n\r\u200D])[\p{Cc}\p{Cf}]|[\uFE00-\uFE0E\u{E0100}-\u{E01EF}]/gu;

function stripInvisibleAndControls(raw: string): string {
  return raw.replace(DISALLOWED_SUGGESTION_CHARS, "");
}

export function readPromptSuggestionSystemPrompt(): string {
  return instructions.read(PROMPT_SUGGESTION_INSTRUCTION_NAME);
}

function escapeTranscriptDelimiters(text: string): string {
  return text.replace(DELIMITER_TAG_PATTERN, (match) =>
    match.replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
  );
}

export function buildPromptSuggestionInput(context: PromptSuggestionTranscript): string {
  const userMessage = escapeTranscriptDelimiters(context.lastUserMessage);
  const assistantReply = escapeTranscriptDelimiters(context.lastAssistantReply);
  return [
    "<conversation_tail>",
    "<user_message>",
    userMessage,
    "</user_message>",
    "<assistant_reply>",
    assistantReply,
    "</assistant_reply>",
    "</conversation_tail>",
  ].join("\n");
}

export function normalizeSuggestedPrompt(raw: string): string | null {
  let text = stripInvisibleAndControls(raw).replace(/\s+/g, " ").trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text.slice(1, -1).trim();
  }
  if (text.length === 0 || text.length > MAX_SUGGESTION_CHARS) return null;
  if (EMPTY_SUGGESTION_PATTERNS.some((pattern) => pattern.test(text))) return null;
  return text;
}

export function parseClaudeJsonOutput(
  stdout: string,
):
  | { readonly ok: true; readonly text: string | null }
  | { readonly ok: false; readonly reason: string } {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "empty stdout" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: "invalid JSON output" };
  }
  if (!Predicate.isObject(parsed)) return { ok: false, reason: "unexpected JSON payload" };
  const { is_error: failed, result } = parsed;
  if (failed === true) {
    const detail = Predicate.isString(result) ? result.trim() : "claude returned is_error";
    return { ok: false, reason: detail.slice(0, MAX_ERROR_LOG_CHARS) };
  }
  return { ok: true, text: Predicate.isString(result) ? normalizeSuggestedPrompt(result) : null };
}

export function buildClaudeCliArgs(
  model: string = DEFAULT_CLAUDE_SUGGESTION_MODEL,
  systemPrompt: string = readPromptSuggestionSystemPrompt(),
): string[] {
  return [
    "-p",
    "--model",
    model,
    "--output-format",
    "json",
    "--no-session-persistence",
    "--tools",
    "",
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--effort",
    "low",
    "--system-prompt",
    systemPrompt,
  ];
}
