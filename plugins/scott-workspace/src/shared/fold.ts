// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/fold.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// A very long message (a pasted log, a whole file) draws folded to its first lines with Show more, so it doesn't make a
// bubble thousands of pixels tall. Only the drawing folds: the message you send, copy or keep as a draft is all of it.
const FOLD_LINES = 30,
  FOLD_CHARS = 2500,
  KEEP_LINES = 12,
  KEEP_CHARS = 700;

/** The first lines of a message long enough to fold, and what Show more says; null when it draws whole. */
export function foldText(text: string): { preview: string; more: string } | null {
  const lines = text.split("\n");
  if (lines.length <= FOLD_LINES && text.length <= FOLD_CHARS) return null;
  let preview = lines.slice(0, KEEP_LINES).join("\n");
  if (preview.length > KEEP_CHARS) {
    const cut = preview.lastIndexOf(" ", KEEP_CHARS);
    preview = preview.slice(0, cut > KEEP_CHARS * 0.8 ? cut : KEEP_CHARS);
  }
  preview = preview.trimEnd() + "…";
  const hidden = lines.length - preview.split("\n").length;
  return {
    preview,
    more:
      hidden > 1
        ? `Show more · ${hidden.toLocaleString("en-US")} more lines`
        : `Show more · ${Math.max(1, Math.round(text.length / 1000))} KB`,
  };
}
