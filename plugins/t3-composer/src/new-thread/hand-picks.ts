import type { ComposerSelection, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { placementOf } from "../machine-picker/machine-options";
import { recorders, type HandPicks, type Picked, type PickRecorder } from "./pick-by-hand";

/** Has the picks made in this composer recorded in `hand`. */
export function recordPicks(composer: PluginComposerApi, hand: HandPicks) {
  recorders.set(composer, (picked, apply) => recordPick(hand, picked, apply));
}

/** Takes the picks for a draft being sent, and leaves none for the prompt after it. */
export function takePicks(hand: HandPicks): Picked {
  const { picked } = hand;
  hand.picked = {};
  return picked;
}

/** Runs a pick or preset of this plugin once every one before it has settled. */
export function inTurn<T>(hand: HandPicks, task: () => Promise<T>): Promise<T> {
  hand.acting = false;
  const run = hand.idle.then(task);
  hand.idle = run.catch(() => {});
  return run;
}

/** Adds a pick. A machine and an environment with no machine to name replace each other. */
export function withPick(before: Picked, requested: Picked): Picked {
  const pick = { ...requested, projectId: undefined };
  if (pick.machine) pick.environment = undefined;
  else if (pick.environment) pick.machine = pick.workspace = undefined;
  return { ...before, ...pick };
}

/** Drops each value the composer no longer has, such as an effort the new model lacks. */
export function stillPicked(picked: Picked, now: ComposerSelection): Picked {
  const { hostId, providerId } = placementOf(now.environment);
  const seen: Picked = {
    ...now,
    machine: hostId ?? undefined,
    workspace: providerId ?? undefined,
    environment: picked.environment,
  };
  return Object.fromEntries(
    Object.entries(picked).filter(([key, value]) => value && seen[key as keyof Picked] === value),
  );
}

/**
 * A pick counts from the click, not from when bb has applied it, so a preset clicked meanwhile
 * keeps it. One bb refuses does not count.
 */
async function recordPick(
  hand: HandPicks,
  ...[picked, apply]: Parameters<PickRecorder>
): ReturnType<PickRecorder> {
  const before = hand.picked;
  const mine = withPick(before, picked);
  hand.picked = mine;
  const outcome = await inTurn(hand, apply);
  // After a later pick, that one settles what counts.
  if (hand.picked === mine)
    hand.picked = outcome.applied ? stillPicked(hand.picked, outcome.applied) : before;
  return outcome;
}
