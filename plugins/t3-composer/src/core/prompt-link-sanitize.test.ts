import { describe, expect, it } from "vite-plus/test";
import {
  MAX_PROMPT_LINK_LENGTH,
  sanitizePromptLinkPayload,
  stripInvisibleChars,
  truncatePromptSafe,
} from "./prompt-link-sanitize";

describe("prompt-links sanitize", () => {
  it("strips zero-width, bidi override/isolate, BOM, and Unicode tag characters", () => {
    const injected = [
      "Hello",
      "\u200B", // ZWSP
      "\u200C", // ZWNJ
      "\u200D", // ZWJ
      "\u200E", // LRM
      "\u200F", // RLM
      "\u202A", // LRE
      "\u202E", // RLO
      "\u2060", // WJ
      "\u2066", // LRI
      "\u206F", // nominal digit shapes
      "\uFEFF", // BOM
      String.fromCodePoint(0xe0001), // Unicode tag language
      String.fromCodePoint(0xe0041), // Unicode tag 'A'
      String.fromCodePoint(0xe007f), // Unicode tag cancel
      "World",
    ].join("");

    const result = stripInvisibleChars(injected);
    expect(result.text).toBe("HelloWorld");
    expect(result.strippedCount).toBe(14);
  });

  it("caps prompt text at 8,000 characters without splitting surrogate pairs", () => {
    const emoji = "😀"; // 2 UTF-16 code units
    const prefix = "a".repeat(MAX_PROMPT_LINK_LENGTH - 1);
    const input = `${prefix}${emoji}tail`;

    const truncated = truncatePromptSafe(input, MAX_PROMPT_LINK_LENGTH);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text.length).toBe(MAX_PROMPT_LINK_LENGTH - 1);
    expect(truncated.text).toBe(prefix);
  });

  it("sanitizes optional metadata fields and ignores unsafe fields", () => {
    const raw = {
      prompt: "Check\u200B this PR",
      repo: "owner/repo\uFEFF",
      pr: "42\u202E",
      provider: "claude",
      model: "claude-sonnet-4-6",
      permissionMode: "full",
      autoSend: true,
    } as Parameters<typeof sanitizePromptLinkPayload>[0];

    const sanitized = sanitizePromptLinkPayload(raw);
    expect(sanitized).toEqual({
      prompt: "Check this PR",
      repo: "owner/repo",
      pr: "42",
      provider: "claude",
      model: "claude-sonnet-4-6",
      strippedCount: 3,
      truncated: false,
    });
    expect("permissionMode" in sanitized).toBe(false);
    expect("autoSend" in sanitized).toBe(false);
  });
});
