/**
 * A plan ask: the Captain asks the user to approve a plan stored as Markdown.
 * Its answers are fixed, so the server, the banner and the Overview read them
 * from here. Pure, so the app bundle imports it without the server.
 */

export const PLAN_APPROVE = "Approve" as const;
/** The one answer that carries feedback, which says what to change. */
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
 * Why feedback cannot go with `answer` on a plan ask, or null: Request changes
 * needs it, and the other answers take none.
 */
export function planFeedbackProblem(answer: string, feedback: string | null): string | null {
  const text = feedback?.trim() ?? "";
  if (answer !== PLAN_CHANGES) {
    return text === "" ? null : `only ${PLAN_CHANGES} takes feedback`;
  }
  if (text === "") return "say what to change";
  if (text.length > PLAN_FEEDBACK_MAX) {
    return `feedback is at most ${PLAN_FEEDBACK_MAX} characters (this is ${text.length})`;
  }
  return null;
}
