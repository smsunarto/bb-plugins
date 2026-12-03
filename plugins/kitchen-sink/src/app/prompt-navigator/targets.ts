import type { OutlineItem } from "./sdk.ts";

/** bb's outline hides below three user messages; the arrows appear and hide with it. */
export const MIN_PROMPTS = 3;

/** Where a revealed prompt lands below the top of the view, matching bb's own reveal. */
export const LANDING_OFFSET_PX = 16;

/** A prompt whose start is more than this far above the top has scrolled above it. */
export const ABOVE_EPSILON_PX = 4;

/** A prompt whose start is within this distance below the top is at the top. */
export const AT_TOP_PX = 24;

/** A mounted user-message row and how far its start sits below the view's top, in px. */
export interface MountedPrompt {
  id: string;
  top: number;
}

/**
 * Where the top of the view is, measured from bb's rows:
 * - `rows`: the user-message rows bb has mounted, in timeline order (at least one).
 * - `sequence`: no user-message row is mounted, so the view is inside one turn;
 *   `seq` is the sequence of a message at or above the top of that turn's rows.
 */
export type Placement =
  | { kind: "rows"; mounted: readonly MountedPrompt[] }
  | { kind: "sequence"; seq: number };

export interface PromptTargets {
  previous: OutlineItem | null;
  next: OutlineItem | null;
}

export const NO_TARGETS: PromptTargets = { previous: null, next: null };

/** The person's own prompts: user messages no other thread sent. */
export function isOwnPrompt(item: OutlineItem): boolean {
  return item.senderThreadId === null;
}

/** The last own prompt with `above(item, index)` and the first with `below(item, index)`. */
function pick(
  users: readonly OutlineItem[],
  above: (item: OutlineItem, index: number) => boolean,
  below: (item: OutlineItem, index: number) => boolean,
): PromptTargets {
  let previous: OutlineItem | null = null;
  let next: OutlineItem | null = null;
  users.forEach((item, index) => {
    if (!isOwnPrompt(item)) return;
    if (above(item, index)) previous = item;
    else if (next === null && below(item, index)) next = item;
  });
  return { previous, next };
}

/** The outline-order range of prompts above the top and below it, from the mounted rows. */
function rowBounds(
  users: readonly OutlineItem[],
  mounted: readonly MountedPrompt[],
): { aboveThrough: number; belowFrom: number } | null {
  const order = new Map(users.map((item, index) => [item.id, index]));
  const indexed = mounted.flatMap((row) => {
    const index = order.get(row.id);
    return index === undefined ? [] : [{ index, top: row.top }];
  });
  if (indexed.length === 0) return null;
  const indexes = indexed.map((row) => row.index);
  const above = indexed.filter((row) => row.top < -ABOVE_EPSILON_PX).map((row) => row.index);
  const below = indexed.filter((row) => row.top > AT_TOP_PX).map((row) => row.index);
  return {
    aboveThrough: above.length > 0 ? Math.max(...above) : Math.min(...indexes) - 1,
    belowFrom: below.length > 0 ? Math.min(...below) : Math.max(...indexes) + 1,
  };
}

/**
 * The person's own prompts nearest the top of the view. Previous is the nearest
 * prompt that starts above the top, including the one being read once its
 * start has scrolled above it; Next is the nearest prompt that starts below the
 * top. Prompts bb has not mounted take their side from outline order: those
 * before the first mounted prompt are above, those after the last are below.
 */
export function promptTargets(
  users: readonly OutlineItem[],
  placement: Placement | null,
): PromptTargets {
  if (placement === null) return NO_TARGETS;
  if (placement.kind === "sequence") {
    const { seq } = placement;
    return pick(
      users,
      (item) => item.messageSeq < seq,
      (item) => item.messageSeq > seq,
    );
  }
  const bounds = rowBounds(users, placement.mounted);
  if (bounds === null) return NO_TARGETS;
  return pick(
    users,
    (_item, index) => index <= bounds.aboveThrough,
    (_item, index) => index >= bounds.belowFrom,
  );
}

export function sameTargets(left: PromptTargets, right: PromptTargets): boolean {
  return left.previous === right.previous && left.next === right.next;
}

/** The person's last own prompt: a thread opens at its latest message, so it is the first Previous. */
export function openingTargets(users: readonly OutlineItem[]): PromptTargets {
  for (let index = users.length - 1; index >= 0; index -= 1) {
    const item = users[index];
    if (item !== undefined && isOwnPrompt(item)) return { previous: item, next: null };
  }
  return NO_TARGETS;
}
