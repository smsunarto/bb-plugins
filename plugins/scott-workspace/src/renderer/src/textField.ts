// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/textField.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
/**
 * Whether a key event's target (or the focused element) is a field that takes typing: an input, textarea, select,
 * contenteditable or combobox. There, ⌘Z and single-letter keys belong to the field, not to yoji.
 */
export const inTextField = (target: EventTarget | null): boolean => {
  const el = target as (Element & { isContentEditable?: boolean }) | null;
  return (
    typeof el?.closest === "function" &&
    (!!el.isContentEditable ||
      !!el.closest('input,textarea,select,[contenteditable],[role="combobox"]'))
  );
};
