import type { Picked } from "../../core/selection";
import type { ComposerSelection } from "@get-bb/plugin-sdk/app";
import { placementOf } from "../../core/placement";
import { isImeComposing } from "@bb-plugins/ui/lib/ime-keyboard";
import { adopt } from "../new-thread/hand-picks";
import type { HandPicks } from "../new-thread/pick-by-hand";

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
  if (!row || row.matches('[aria-disabled="true"], [data-disabled="true"]')) return null;
  const [, machine, workspace] =
    /^(?:(?:provider|machine):)?(host_\w+)(?::(.+))?$/.exec(row.getAttribute("data-value") ?? "") ??
    [];
  return machine ? { machine, workspace } : null;
}

/**
 * Records the picks made in bb's own menus, which the SDK reports only as a changed selection.
 * bb commits such a pick inside its click or key event, so a change in the same task is one,
 * and a default, a reset or a slow catalog filling in is not. While a pick or preset of this
 * plugin is applied, a change is taken for its own. bb's machine rows name their value in
 * `data-value`, so one of those counts even then, or when it was the one already checked.
 */
export function watchPicks(hand: HandPicks) {
  let seen: ComposerSelection | null = null;
  let acting = false;
  let row: Picked | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function take(pick: Picked, now: ComposerSelection) {
    hand.asked++;
    // bb gives a new model its own effort and speed. A new machine's catalog is still loading.
    adopt(hand, pick, now, !!pick.model);
  }
  /** Takes the row chosen once the composer is on it. */
  function takeRow(now: ComposerSelection) {
    const { hostId, providerId } = placementOf(now.environment);
    if (!row || row.machine !== hostId || (row.workspace ?? providerId) !== providerId)
      return false;
    take(row, now);
    row = null;
    return true;
  }
  function act(event: Event) {
    if (event instanceof KeyboardEvent && isImeComposing(event)) return;
    clearTimeout(timer);
    acting = true;
    timer = setTimeout(() => {
      acting = false;
    }, 0);
    row = chosenPlace(event);
    if (seen) takeRow(seen);
  }
  // bb's menus render in portals on the body, outside this composer.
  document.addEventListener("click", act, true);
  document.addEventListener("keydown", act, true);
  return {
    /** Takes each selection as it commits. */
    see(selection: ComposerSelection) {
      const pick = acting && !hand.running && seen && changedByHand(seen, selection);
      seen = selection;
      // One change per press. What it sets off, such as a new project's saved model, is not one.
      acting = false;
      if (!takeRow(selection) && pick) take(pick, selection);
    },
    stop() {
      clearTimeout(timer);
      document.removeEventListener("click", act, true);
      document.removeEventListener("keydown", act, true);
    },
  };
}
