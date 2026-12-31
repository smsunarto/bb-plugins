import type { Picked } from "../../core/selection";
import type { applySelection } from "../composer/apply-selection";

// The startup bundle's side of `hand-picks.ts`, which loads with the presets.

type Outcome = Awaited<ReturnType<typeof applySelection>>;

/**
 * What the user picked by hand in one draft, which a preset never changes. This is the one
 * record of it: bb reports a selection without saying who made it. It lives as long as its
 * draft (`PopupDraft.hand`, or the page's own), so a sent or emptied draft starts clean.
 */
export interface HandPicks {
  picked: Picked;
  /** Settles once every pick and preset asked for so far has. */
  idle: Promise<unknown>;
  /** Whether one of them is being applied, so a change of the selection is its own. */
  running: boolean;
  /** Counts the picks asked for, so a preset knows when there is a newer one. */
  asked: number;
  record?: (picked: Picked, apply: () => Promise<Outcome>) => Promise<Outcome>;
}

export const noHandPicks = (): HandPicks => ({
  picked: {},
  idle: Promise.resolve(),
  running: false,
  asked: 0,
});

/** The picks of each composer that has presets. */
export const hands = new WeakMap<object, HandPicks>();

/** Takes the picks for a draft being sent, and leaves none for the prompt after it. */
export function takePicks(hand: HandPicks): Picked {
  const { picked } = hand;
  hand.picked = {};
  return picked;
}

/** Applies a pick made by hand, which a preset then keeps where the composer has presets. */
export function pickByHand(composer: object, picked: Picked, apply: () => Promise<Outcome>) {
  const record = hands.get(composer)?.record;
  return record ? record(picked, apply) : apply();
}
