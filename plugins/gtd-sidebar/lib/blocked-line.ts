/** The longest reason `mark_blocked` takes. */
export const BLOCKED_REASON_MAX = 200;

/** A thread that marked itself blocked. */
export interface BlockedMark {
  threadId: string;
  /** What it is blocked on: one plain line. */
  reason: string;
  markedAt: number;
}

// Characters nobody sees, such as a zero-width space or a mark that reorders the
// text around it. The first group is the joiner that makes one emoji of two.
const INVISIBLE =
  /(\p{Extended_Pictographic}[\ufe0f\p{Emoji_Modifier}]?\u200d(?=\p{Extended_Pictographic}))|\p{Cf}/gu;

/** An agent's reason as one plain line; empty when it says nothing. */
export const plainLine = (text: string): string =>
  text
    .replace(INVISIBLE, "$1")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();

/** The reason wherever a row says it: its tooltip and its description. */
export const blockedLine = (reason: string): string => `Blocked: ${reason}`;
