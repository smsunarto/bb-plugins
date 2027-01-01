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
/**
 * What breaks a line on a one-line surface: LF, CR, vertical tab, form feed,
 * NEXT LINE (U+0085), and LINE and PARAGRAPH SEPARATOR.
 */
const LINE_BREAK = /\r\n?|[\n\v\f\u0085\u2028\u2029]/u;

/**
 * The code points trimmed off an answer's ends: JavaScript's whitespace
 * (`\s`) plus NEXT LINE, which `\s` leaves out. SQL that compares a stored
 * answer trims the same set (`ANSWER_TRIM_SQL`).
 */
const ANSWER_SPACE = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004,
  0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
] as const;
const SPACE_CLASS = `[${ANSWER_SPACE.map((point) => `\\u{${point.toString(16)}}`).join("")}]`;
const ENDS = new RegExp(`^${SPACE_CLASS}+|${SPACE_CLASS}+$`, "gu");

/** SQLite `TRIM(answer, …)`'s second argument: the same set `trimAnswer` trims. */
export const ANSWER_TRIM_SQL = `char(${ANSWER_SPACE.join(", ")})`;

/** The answer without its outer whitespace, as it is compared and shown on one line. */
export function trimAnswer(answer: string): string {
  return answer.replace(ENDS, "");
}

/** Whether `answer`, trimmed, is exactly `option`: `Ship ` from a terminal is Ship. */
export function answerIs(answer: string | null | undefined, option: string): boolean {
  return answer != null && trimAnswer(normalizeAnswer(answer)) === option;
}

/** The answer as stored and compared: CRLF and CR become LF; nothing else changes. */
export function normalizeAnswer(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n");
}

/** An answer's length in Unicode code points, as the limit counts it. */
export function answerLength(answer: string): number {
  return [...answer].length;
}

/** Why an answer cannot be recorded: blank, or `over` code points past the limit. */
export type AnswerProblem = { kind: "blank" } | { kind: "too-long"; length: number; over: number };

/** Why `raw`, as typed or passed, cannot be recorded, or null when it can. */
export function answerProblem(raw: string): AnswerProblem | null {
  const answer = normalizeAnswer(raw);
  if (trimAnswer(answer) === "") return { kind: "blank" };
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
 * The answer for a one-line surface, trimmed: whole when it is one line of at
 * most `INLINE_MAX` code points (`full`), so `Redis\n` shows as `Redis`;
 * otherwise its first line cut at a whole code point and ending in `…`.
 */
export function answerLine(answer: string): { text: string; full: boolean } {
  const trimmed = trimAnswer(answer);
  if (!LINE_BREAK.test(trimmed) && answerLength(trimmed) <= INLINE_MAX) {
    return { text: trimmed, full: true };
  }
  const first = trimAnswer(trimmed.split(LINE_BREAK, 1)[0]!);
  const points = Array.from(first);
  const cut = points.length > PREVIEW_MAX ? points.slice(0, PREVIEW_MAX).join("") : first;
  // `…` stands for the rest, so the cut drops its own closing space or punctuation.
  return { text: `${cut.replace(/[\s.,;:]+$/u, "")}…`, full: false };
}

export const PLAN_APPROVE = "Approve" as const;
/** The one answer that carries feedback, which says what to change; a ship ask takes it too. */
export const PLAN_CHANGES = "Request changes" as const;
export const PLAN_HOLD = "Hold" as const;
/** A plan ask's options, in the order its buttons show and keys 1 to 3 pick them. */
export const PLAN_ANSWERS = [PLAN_APPROVE, PLAN_CHANGES, PLAN_HOLD] as const;
export type PlanAnswer = (typeof PLAN_ANSWERS)[number];

/** The most a plan file holds: the banner shows it inline, and every queue read carries it. */
export const PLAN_MAX_BYTES = 64 * 1024;
/** The most feedback a Request changes answer carries, in characters. */
export const PLAN_FEEDBACK_MAX = 4000;

export function isPlanAnswer(answer: string): answer is PlanAnswer {
  return (PLAN_ANSWERS as readonly string[]).includes(answer);
}

/**
 * Why feedback cannot go with `answer` on a plan or ship ask, or null: Request
 * changes needs it, and the other answers take none.
 */
export function planFeedbackProblem(answer: string, feedback: string | null): string | null {
  const text = feedback?.trim() ?? "";
  if (!answerIs(answer, PLAN_CHANGES)) {
    return text === "" ? null : `only ${PLAN_CHANGES} takes feedback`;
  }
  if (text === "") return "say what to change";
  if (text.length > PLAN_FEEDBACK_MAX) {
    return `feedback is at most ${PLAN_FEEDBACK_MAX} characters (this is ${text.length})`;
  }
  return null;
}
