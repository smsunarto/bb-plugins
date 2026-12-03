/**
 * An ask's answer: an option's label, or words the user typed into Other…,
 * which may run to several lines. This file holds the one rule for a new
 * answer, which the banner, the `resolveAsk` schema and `bb captain ask
 * resolve` all apply, and the one preview every one-line surface (the
 * Captain's wake, a status row, a Sending… row) shows, so a long answer is
 * previewed and marked rather than cut.
 *
 * The rule: line breaks are normalized to `\n`; an answer blank after
 * trimming is refused; otherwise it is kept exactly as given, leading spaces
 * and a final newline included; and its length, in Unicode code points, may
 * not pass `ASK_ANSWER_MAX`. Too long is refused, never shortened.
 */

/** The longest answer, in Unicode code points after normalizing line breaks. */
export const ASK_ANSWER_MAX = 4000;

/** A one-line answer up to this many code points shows whole on one line, as every option does. */
const INLINE_MAX = 200;
/** A longer answer's preview: its first line, cut to this many code points. */
const PREVIEW_MAX = 120;
/** What breaks a line on a one-line surface, LINE and PARAGRAPH SEPARATOR included. */
const LINE_BREAK = /\r\n?|[\n\u2028\u2029]/u;

/** The answer as stored and compared: CRLF and CR become LF; nothing else changes. */
export function normalizeAnswer(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n");
}

/** An answer's length in Unicode code points, as the limit counts it. */
export function answerLength(answer: string): number {
  let length = 0;
  for (const _ of answer) length += 1;
  return length;
}

/** Why an answer cannot be recorded: blank, or `over` code points past the limit. */
export type AnswerProblem = { kind: "blank" } | { kind: "too-long"; length: number; over: number };

/** Why `raw`, as typed or passed, cannot be recorded, or null when it can. */
export function answerProblem(raw: string): AnswerProblem | null {
  const answer = normalizeAnswer(raw);
  if (answer.trim() === "") return { kind: "blank" };
  const length = answerLength(answer);
  return length > ASK_ANSWER_MAX
    ? { kind: "too-long", length, over: length - ASK_ANSWER_MAX }
    : null;
}

const COUNT = new Intl.NumberFormat("en-US");

/** A count of characters, singular for one: `1 character`, `4,001 characters`. */
export function characters(count: number): string {
  return `${COUNT.format(count)} ${count === 1 ? "character" : "characters"}`;
}

/** Why an answer is refused, in words for the banner, the RPC and the CLI. */
export function describeAnswerProblem(problem: AnswerProblem): string {
  if (problem.kind === "blank") return "an answer needs words";
  return `the answer is ${characters(problem.length)}; the most is ${characters(ASK_ANSWER_MAX)}`;
}

/**
 * The answer for a one-line surface: the whole answer when it is one line of
 * at most `INLINE_MAX` code points (`full`), otherwise its first non-blank
 * line cut at a whole code point and ending in `…`.
 */
export function answerLine(answer: string): { text: string; full: boolean } {
  if (!LINE_BREAK.test(answer) && answerLength(answer) <= INLINE_MAX) {
    return { text: answer, full: true };
  }
  const first = answer.trim().split(LINE_BREAK, 1)[0]!.trimEnd();
  const points = Array.from(first);
  const cut = points.length > PREVIEW_MAX ? points.slice(0, PREVIEW_MAX).join("") : first;
  // `…` stands for the rest, so the cut drops its own closing space or punctuation.
  return { text: `${cut.replace(/[\s.,;:]+$/u, "")}…`, full: false };
}
