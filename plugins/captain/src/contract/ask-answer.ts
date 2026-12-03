/**
 * An ask's answer: an option's label, or words the user typed into Other…,
 * which may run to several lines. Every surface that shows an answer on one
 * line (the Captain's wake, a status row, a Sending… row) takes `answerLine`,
 * so a long answer is previewed and marked rather than cut silently.
 */

/** The longest answer, in UTF-16 units after trimming, as zod and a textarea count them. */
export const ASK_ANSWER_MAX = 4000;

/** A one-line answer up to this length shows in full on one line, as every option does. */
const INLINE_MAX = 200;
/** A longer answer's preview: its first line, cut to this length. */
const PREVIEW_MAX = 120;

/** The answer as stored and compared: line breaks as `\n`, outer whitespace trimmed. */
export function normalizeAnswer(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n").trim();
}

/**
 * The answer for a one-line surface: the whole answer when it is one short
 * line (`full`), otherwise its first line cut short and ending in `…`.
 */
export function answerLine(answer: string): { text: string; full: boolean } {
  if (answer.length <= INLINE_MAX && !answer.includes("\n")) return { text: answer, full: true };
  const first = answer.split("\n", 1)[0]!.trimEnd();
  const cut = first.length > PREVIEW_MAX ? first.slice(0, PREVIEW_MAX) : first;
  // `…` stands for the rest, so the cut drops its own closing space or punctuation.
  return { text: `${cut.replace(/[\s.,;:]+$/u, "")}…`, full: false };
}
