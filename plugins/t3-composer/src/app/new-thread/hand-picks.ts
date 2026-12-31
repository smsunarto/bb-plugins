import { withoutUnset } from "../../core/selection";
import type { Picked } from "../../core/selection";
import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { placementOf } from "../../core/placement";

import { hands, type HandPicks } from "./pick-by-hand";

/** Has the picks made in this composer recorded in `hand`. */
export function recordPicks(composer: PluginComposerApi, hand: HandPicks) {
  hands.set(composer, hand);
  hand.record = (picked, apply) => {
    // The later of a preset and a project typed by hand decides the project.
    if (!(picked as ComposerSelection).projectId) hand.asked++;
    return inTurn(hand, async () => {
      const outcome = await apply();
      if (outcome.applied) adopt(hand, picked, outcome.applied, true);
      return outcome;
    });
  };
}

/** Runs a pick or preset of this plugin once every one before it has settled. */
export function inTurn<T>(hand: HandPicks, task: () => Promise<T>): Promise<T> {
  const run = hand.idle
    .then(() => {
      hand.running = true;
      return task();
    })
    .finally(() => {
      hand.running = false;
    });
  hand.idle = run.catch(() => {});
  return run;
}

/**
 * Counts what bb adopted of a pick; what it refused leaves the earlier pick standing. A new
 * machine takes the place of the old one and its workspace. With `settled`, a pick this one
 * moved away, such as an effort the new model lacks, stops counting.
 */
export function adopt(hand: HandPicks, pick: Picked, now: ComposerSelection, settled: boolean) {
  const { hostId, providerId } = placementOf(now.environment);
  const seen = { ...now, projectId: undefined, machine: hostId, workspace: providerId };
  const held = (picked: Picked): Picked =>
    Object.fromEntries(
      Object.entries(picked).filter(([key, value]) => value && seen[key as keyof Picked] === value),
    );
  const adopted = held(pick);
  if (!Object.keys(adopted).length) return;
  const { machine, workspace, environment, ...rest } = hand.picked;
  // No key without a value: a failed send merges these over the picks it puts back.
  hand.picked = withoutUnset({
    ...(adopted.machine
      ? held({ workspace })
      : !adopted.environment && { machine, workspace, environment }),
    ...(settled ? held(rest) : rest),
    ...adopted,
  });
}
