/**
 * Display width in terminal-style columns: one per grapheme, two for an emoji
 * or an East Asian Wide or Fullwidth character (UAX #11, the main blocks).
 */

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

const EMOJI =
  /\p{Emoji_Presentation}|\p{Extended_Pictographic}\u{FE0F}|\p{Regional_Indicator}|[#*0-9]\u{FE0F}?\u{20E3}/u;

const WIDE =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Yi}\u2E80-\u303E\u3200-\u33FF\uFE10-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{1F200}-\u{1F2FF}]/u;

function graphemeWidth(grapheme: string): 1 | 2 {
  return EMOJI.test(grapheme) || WIDE.test(grapheme) ? 2 : 1;
}

/** Columns `text` takes on screen. */
export function displayWidth(text: string): number {
  let width = 0;
  for (const { segment } of segmenter.segment(text)) width += graphemeWidth(segment);
  return width;
}

/** `text` cut to at most `columns` columns, ending in "…" when it was cut. */
export function clip(text: string, columns: number): string {
  const kept: string[] = [];
  let width = 0;
  for (const { segment } of segmenter.segment(text)) {
    width += graphemeWidth(segment);
    if (width > columns) {
      while (kept.length > 0 && displayWidth(`${kept.join("")}…`) > columns) kept.pop();
      return `${kept.join("")}…`;
    }
    kept.push(segment);
  }
  return text;
}

/** `text` cut to at most `maxWidth` columns without an ellipsis. */
export function truncateToWidth(text: string, maxWidth: number): string {
  let width = 0;
  let end = 0;
  for (const segment of segmenter.segment(text)) {
    const next = width + graphemeWidth(segment.segment);
    if (next > maxWidth) break;
    width = next;
    end = segment.index + segment.segment.length;
  }
  return text.slice(0, end);
}
