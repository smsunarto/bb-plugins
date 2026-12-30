/** The longest reason `mark_blocked` takes. */
export const BLOCKED_REASON_MAX = 200;

/** A thread that marked itself blocked. */
export interface BlockedMark {
  threadId: string;
  /** What it is blocked on: one plain line. */
  reason: string;
  markedAt: number;
}

// Control characters, and the marks that reorder the text around them.
const UNPRINTED = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** An agent's reason as one plain line; empty when it says nothing. */
export const plainLine = (text: string): string =>
  text.replace(UNPRINTED, " ").replace(/\s+/g, " ").trim();

/** The reason wherever a row says it: its tooltip and its description. */
export const blockedLine = (reason: string): string => `Blocked: ${reason}`;
