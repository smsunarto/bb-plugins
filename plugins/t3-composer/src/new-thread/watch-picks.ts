import type { ComposerSelection } from "@get-bb/plugin-sdk/app";
import { placementOf } from "../machine-picker/machine-options";
import { stillPicked, withPick } from "./hand-picks";
import type { HandPicks, Picked } from "./pick-by-hand";

/**
 * The value a change of the selection picked, when a click or key made it. One pick can move
 * other values with it, such as the model on a machine that lacks the old one: only the value
 * the user reached for counts. bb resets the pickers for a new project, which picks none.
 */
export function changedByHand(before: ComposerSelection, after: ComposerSelection): Picked | null {
  if (after.projectId !== before.projectId) return null;
  if (JSON.stringify(after.environment) !== JSON.stringify(before.environment)) {
    const was = placementOf(before.environment);
    const { hostId, providerId } = placementOf(after.environment);
    if (!hostId) return after.environment ? { environment: after.environment } : null;
    // Only its inputs changed, such as the branch.
    if (hostId === was.hostId && providerId === was.providerId) return null;
    return { machine: hostId, workspace: providerId ?? undefined };
  }
  const { providerId, model, reasoningLevel, serviceTier, permissionMode } = after;
  if (providerId !== before.providerId || model !== before.model) return { providerId, model };
  if (reasoningLevel !== before.reasoningLevel) return { reasoningLevel };
  if (serviceTier !== before.serviceTier) return { serviceTier };
  return permissionMode === before.permissionMode ? null : { permissionMode };
}

/** The machine and environment row of bb's menu that a click or Enter chooses. */
function chosenPlace(event: Event): Picked | null {
  if (!(event.target instanceof Element)) return null;
  const row =
    event instanceof KeyboardEvent
      ? event.key === "Enter" &&
        event.target.closest("[cmdk-root]")?.querySelector('[cmdk-item][data-selected="true"]')
      : event.target.closest("[cmdk-item]");
  const value = row ? row.getAttribute("data-value") : null;
  const [, machine, workspace] =
    /^(?:(?:provider|machine):)?(host_\w+)(?::(.+))?$/.exec(value ?? "") ?? [];
  return machine ? { machine, workspace } : null;
}

/**
 * Records the picks made in bb's own menus, which the SDK reports only as a changed selection.
 * bb commits such a pick inside its click or key event, so a change in the same task is one,
 * and a default, a reset or a slow catalog filling in is not. bb's machine rows also name
 * their value in `data-value`, which counts choosing the one already checked.
 */
export function watchPicks(hand: HandPicks) {
  let seen: ComposerSelection | null = null;
  function act(event: Event) {
    hand.acting = true;
    setTimeout(() => {
      hand.acting = false;
    }, 0);
    const place = chosenPlace(event);
    if (place) hand.picked = withPick(hand.picked, place);
  }
  // bb's menus render in portals on the body, outside this composer.
  document.addEventListener("click", act, true);
  document.addEventListener("keydown", act, true);
  return {
    /** Takes each selection as it commits. */
    see(selection: ComposerSelection) {
      const pick = hand.acting && seen && changedByHand(seen, selection);
      seen = selection;
      // One change per press. What it sets off, such as a new project's saved model, is not one.
      hand.acting = false;
      if (!pick) return;
      hand.picked = withPick(hand.picked, pick);
      // bb gives a new model its own effort and speed. A new machine's catalog is still loading.
      if (pick.model) hand.picked = stillPicked(hand.picked, selection);
    },
    stop() {
      document.removeEventListener("click", act, true);
      document.removeEventListener("keydown", act, true);
    },
  };
}
