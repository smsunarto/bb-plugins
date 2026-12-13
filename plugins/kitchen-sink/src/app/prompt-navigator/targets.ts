import type { ExperimentalConversationOutlineItem } from "@get-bb/plugin-sdk/app";

/** The fields of an outline item the navigator reads. */
export type OutlineItem = Pick<
  ExperimentalConversationOutlineItem,
  "id" | "messageSeq" | "senderThreadId"
>;

/** bb's outline hides below three user messages; the arrows appear and hide with it. */
export const MIN_PROMPTS = 3;

/** A prompt whose start is more than this far above the top has scrolled above it. */
export const ABOVE_EPSILON_PX = 4;

/** A row starting within this distance below the top is at the top (bb reveals 16px down). */
export const AT_TOP_PX = 24;

/** Rows further apart than this belong to different windows. */
export const WINDOW_GAP_PX = 64;

/** A timeline row's box, relative to the top of the scroll viewport, in px. */
export interface RowBox {
  id: string;
  top: number;
  bottom: number;
  /** Document order among the mounted rows. */
  index: number;
}

/** A window spacer's box, relative to the top of the scroll viewport, in px. */
export interface SpacerBox {
  top: number;
  bottom: number;
}

export interface PromptTargets {
  previous: OutlineItem | null;
  next: OutlineItem | null;
}

export const NO_TARGETS: PromptTargets = { previous: null, next: null };

/** The person's own prompts: user messages no other thread sent. */
export function isOwnPrompt(item: OutlineItem): boolean {
  return item.senderThreadId === null;
}

function breaksWindow(end: number, row: RowBox, spacers: readonly SpacerBox[]): boolean {
  if (row.top - end > WINDOW_GAP_PX) return true;
  return spacers.some(
    (spacer) => spacer.bottom > spacer.top && spacer.top >= end - 1 && spacer.bottom <= row.top + 1,
  );
}

function distanceFromTop(block: readonly RowBox[]): number {
  const start = Math.min(...block.map((row) => row.top));
  const end = Math.max(...block.map((row) => row.bottom));
  if (start > 0) return start;
  return end <= 0 ? -end : 0;
}

/**
 * The rows of the window around the top of the view. bb mounts a window of
 * rows around the view and keeps a few others mounted far away (the final row,
 * rows clicked earlier); a window spacer or a wide gap separates them. The
 * window is the run of rows holding the top of the view, or the run nearest it.
 */
export function windowAtTop(rows: readonly RowBox[], spacers: readonly SpacerBox[]): RowBox[] {
  const sorted = [...rows].sort((left, right) => left.top - right.top);
  const blocks: RowBox[][] = [];
  let current: RowBox[] = [];
  let end = Number.NEGATIVE_INFINITY;
  for (const row of sorted) {
    if (current.length > 0 && breaksWindow(end, row, spacers)) {
      blocks.push(current);
      current = [];
      end = Number.NEGATIVE_INFINITY;
    }
    current.push(row);
    end = Math.max(end, row.bottom);
  }
  if (current.length > 0) blocks.push(current);
  let best: RowBox[] = [];
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const block of blocks) {
    const distance = distanceFromTop(block);
    if (distance < bestDistance) {
      best = block;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Where the top of the view is, as a message sequence, from the window's rows
 * whose sequence is known (`seqOf`): user prompts always, replies once read.
 * Tool rows have none, so the nearest known row in the window stands in.
 * - The last known row starting at or just below the top places it: a prompt
 *   whose start has scrolled above the top counts as above it.
 * - With every known row below the top, the top is just before the first.
 * Null when the window holds no known row.
 */
export function topSequence(
  window: readonly RowBox[],
  seqOf: (id: string) => number | undefined,
  isPrompt: (id: string) => boolean,
): number | null {
  let atOrAbove: { row: RowBox; seq: number } | null = null;
  let firstBelow: { row: RowBox; seq: number } | null = null;
  for (const row of window) {
    const seq = seqOf(row.id);
    if (seq === undefined) continue;
    if (row.top <= AT_TOP_PX) {
      if (atOrAbove === null || row.top > atOrAbove.row.top) atOrAbove = { row, seq };
    } else if (firstBelow === null || row.top < firstBelow.row.top) {
      firstBelow = { row, seq };
    }
  }
  if (atOrAbove !== null) {
    const { row, seq } = atOrAbove;
    return isPrompt(row.id) && row.top < -ABOVE_EPSILON_PX ? seq + 0.25 : seq;
  }
  return firstBelow === null ? null : firstBelow.seq - 0.5;
}

/**
 * The person's own prompts on either side of `top`: Previous is the last with
 * a lower sequence, Next the first with a higher one.
 */
export function promptTargets(users: readonly OutlineItem[], top: number | null): PromptTargets {
  if (top === null) return NO_TARGETS;
  let previous: OutlineItem | null = null;
  // The SDK supplies oldest first, so the first higher own sequence is final.
  for (const item of users) {
    if (!isOwnPrompt(item)) continue;
    if (item.messageSeq < top) previous = item;
    else if (item.messageSeq > top) return { previous, next: item };
  }
  return { previous, next: null };
}

/**
 * Targets when the window holds no row with a known sequence (only tool rows).
 * Tool rows carry no sequence and nothing that maps them to a turn in the
 * outline, so the tools sit somewhere between the nearest known rows before
 * and after the window in document order (`lower`, `upper`; null where there
 * is none). An own prompt with a sequence between them is unmounted, and may
 * be above or below the top: then either arrow could skip it, so neither has
 * a target. Otherwise Previous is the last own prompt at or before `lower`
 * and Next the first at or after `upper`.
 */
export function boundedTargets(
  users: readonly OutlineItem[],
  lower: number | null,
  upper: number | null,
): PromptTargets {
  const low = lower ?? Number.NEGATIVE_INFINITY;
  const high = upper ?? Number.POSITIVE_INFINITY;
  let previous: OutlineItem | null = null;
  let next: OutlineItem | null = null;
  for (const item of users) {
    if (!isOwnPrompt(item)) continue;
    if (item.messageSeq > low && item.messageSeq < high) return NO_TARGETS;
    if (lower !== null && item.messageSeq <= lower) previous = item;
    else if (upper !== null && item.messageSeq >= upper && next === null) next = item;
  }
  return { previous, next };
}

/**
 * The person's own prompts either side of the top of the view, from the
 * mounted rows in document order, the window at the top and the sequences known
 * for rows (`seqOf`: prompts, and replies bb has loaded). Null while the
 * window holds no known row and the thread's replies are not all loaded
 * (`repliesKnown`): its rows may be replies not loaded yet, so rows around it
 * cannot stand in.
 */
export function targetsFromWindow(
  users: readonly OutlineItem[],
  rows: readonly RowBox[],
  window: readonly RowBox[],
  seqOf: (id: string) => number | undefined,
  isPrompt: (id: string) => boolean,
  repliesKnown: boolean,
): PromptTargets | null {
  if (window.length === 0) return NO_TARGETS;
  const top = topSequence(window, seqOf, isPrompt);
  if (top !== null) return promptTargets(users, top);
  if (!repliesKnown) return null;
  const first = Math.min(...window.map((row) => row.index));
  const last = Math.max(...window.map((row) => row.index));
  let lower: number | null = null;
  let upper: number | null = null;
  for (const row of rows) {
    const seq = seqOf(row.id);
    if (seq === undefined) continue;
    if (row.index < first) lower = seq;
    else if (row.index > last && upper === null) upper = seq;
  }
  return boundedTargets(users, lower, upper);
}

export function sameTargets(left: PromptTargets, right: PromptTargets): boolean {
  return left.previous === right.previous && left.next === right.next;
}

/** A thread opens at its latest message, so the last own prompt is the first Previous. */
export function openingTargets(users: readonly OutlineItem[]): PromptTargets {
  for (let index = users.length - 1; index >= 0; index -= 1) {
    const item = users[index];
    if (item !== undefined && isOwnPrompt(item)) return { previous: item, next: null };
  }
  return NO_TARGETS;
}
