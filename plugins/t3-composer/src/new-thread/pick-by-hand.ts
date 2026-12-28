import type { ComposerSelection } from "@get-bb/plugin-sdk/app";
import type { applySelection } from "../composer-settings/apply-selection";

// The startup bundle's side of `hand-picks.ts`, which loads with the presets.

type Outcome = Awaited<ReturnType<typeof applySelection>>;

/** The values picked by hand. The project is left out: choosing one is what a preset is for. */
export interface Picked extends Omit<ComposerSelection, "projectId"> {
  /** The machine, by host id. */
  machine?: string;
  /** The environment provider picked on that machine. */
  workspace?: string;
  /** Only an environment on no machine of its own to name: a reused one, or a new machine's. */
  environment?: ComposerSelection["environment"];
}

/**
 * What the user picked by hand in one draft, which a preset never changes. This is the one
 * record of it: bb reports a selection without saying who made it. It lives as long as its
 * draft (`PopupDraft.hand`, or the page's own), so a sent or emptied draft starts clean.
 */
export interface HandPicks {
  picked: Picked;
  /** Settles once every pick and preset asked for so far has. */
  idle: Promise<unknown>;
  /** During a click or key whose change of the selection would be bb's own (`watchPicks`). */
  acting: boolean;
}

export const noHandPicks = (): HandPicks => ({
  picked: {},
  idle: Promise.resolve(),
  acting: false,
});

export type PickRecorder = (picked: Picked, apply: () => Promise<Outcome>) => Promise<Outcome>;
export const recorders = new WeakMap<object, PickRecorder>();

/** Applies a pick made by hand, which a preset then keeps where the composer has presets. */
export function pickByHand(composer: object, picked: Picked, apply: () => Promise<Outcome>) {
  const record = recorders.get(composer);
  return record ? record(picked, apply) : apply();
}
