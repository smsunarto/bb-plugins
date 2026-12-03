/**
 * Typed answers run through every path that takes one (the banner, the
 * `resolveAsk` RPC, `bb captain ask resolve`), so the three agree on the rule
 * in `src/contract/ask-answer.ts`. `stored` is what `ask show --json` reports;
 * `refusal` is the server's reason, `cut` the banner's, for a refused answer.
 */
export type AnswerCase = { name: string; raw: string } & (
  | { stored: string }
  | { refusal: string; cut: string | null }
);

const letters = (count: number) => "a".repeat(count);

export const ANSWER_CASES: AnswerCase[] = [
  {
    name: "an emoji as the 4,000th character",
    raw: `${letters(3_999)}🙂`,
    stored: `${letters(3_999)}🙂`,
  },
  {
    name: "a CRLF that ends at the limit once it is one line break",
    raw: `${letters(3_998)}\r\nb`,
    stored: `${letters(3_998)}\nb`,
  },
  {
    name: "leading spaces, an indented line and a final newline, kept as pasted",
    raw: "    first\n        second\n",
    stored: "    first\n        second\n",
  },
  {
    name: "a trailing space one past the limit",
    raw: `${letters(4_000)} `,
    refusal: "the answer is 4,001 characters; the most is 4,000 characters",
    cut: "cut 1 character",
  },
  {
    name: "4,001 letters",
    raw: letters(4_001),
    refusal: "the answer is 4,001 characters; the most is 4,000 characters",
    cut: "cut 1 character",
  },
  {
    name: "only spaces and line breaks",
    raw: "  \n\t \r\n ",
    refusal: "an answer needs words",
    cut: null,
  },
];
