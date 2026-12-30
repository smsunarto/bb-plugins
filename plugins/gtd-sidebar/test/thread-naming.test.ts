import assert from "node:assert/strict";
import { describe, test } from "vite-plus/test";
import { normalizeProjectTitleInstructions, sanitizeGeneratedTitle } from "../lib/thread-naming.ts";

describe("normalizeProjectTitleInstructions", () => {
  test("normalizes line endings and caps instructions at 8,000 characters", () => {
    assert.equal(normalizeProjectTitleInstructions("  first\r\nsecond\r  "), "first\nsecond");
    assert.equal(normalizeProjectTitleInstructions("x".repeat(8_100)).length, 8_000);
  });
});

describe("sanitizeGeneratedTitle", () => {
  test("preserves useful scope, detail, and question punctuation", () => {
    assert.equal(
      sanitizeGeneratedTitle("  🧪 [GTD Sidebar] Title accuracy   vs cost  "),
      "[GTD Sidebar] Title accuracy vs cost",
    );
    assert.equal(
      sanitizeGeneratedTitle("[Monaco] Can TextMate work?"),
      "[Monaco] Can TextMate work?",
    );
    assert.equal(sanitizeGeneratedTitle('  Keep   "quotes".  '), 'Keep "quotes".');
  });

  test("enforces a grapheme-safe defensive cap", () => {
    const grapheme = "👩🏽‍💻";
    assert.equal(
      sanitizeGeneratedTitle(`Task ${grapheme.repeat(100)}`),
      `Task ${grapheme.repeat(91)}`,
    );
    assert.equal(sanitizeGeneratedTitle("e\u0301".repeat(100)), "e\u0301".repeat(96));
    assert.equal(sanitizeGeneratedTitle("x".repeat(100)), "x".repeat(96));
  });

  test("removes generated activity prefixes without losing the task", () => {
    for (const emoji of ["☑️", "🛠️", "🔎", "⚙️", "🐛", "🧪", "📦", "♻️", "🚀", "📝"]) {
      assert.equal(
        sanitizeGeneratedTitle(`${emoji} [Auth] Signup validation`),
        "[Auth] Signup validation",
      );
    }
  });

  test("rejects empty or prefix-only output", () => {
    for (const title of ["   ", "☑️", "🧪 [GTD Sidebar]", "[GTD + Vimium]", "♻️ [GTD] ---"]) {
      assert.equal(sanitizeGeneratedTitle(title), null, title);
    }
  });
});
