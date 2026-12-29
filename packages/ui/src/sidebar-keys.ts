import type { KeyboardEvent } from "react";

export type SidebarMove = "previous" | "next" | "first" | "last";

const MOVES: Readonly<Record<string, SidebarMove>> = {
  ArrowUp: "previous",
  ArrowDown: "next",
  Home: "first",
  End: "last",
};
const STOP = "[data-sidebar-stop]";
const TOGGLE = "[data-sidebar-toggle]";

/** What the arrows land on for `element`: itself, or its row's link for a row's chevron. */
function stopOf(element: Element): HTMLElement | null {
  return (
    element.closest<HTMLElement>(STOP) ??
    element.closest(TOGGLE)?.closest("[data-sidebar-row]")?.querySelector<HTMLElement>(STOP) ??
    null
  );
}

/** The button that folds what `stop` holds: the stop itself, or the chevron beside a link. */
function toggleOf(stop: HTMLElement): HTMLElement | null {
  if (stop.hasAttribute("aria-expanded")) return stop;
  return stop.closest("[data-sidebar-row]")?.querySelector<HTMLElement>(TOGGLE) ?? null;
}

/** A closing panel's copy of its rows is inert, and nothing to land on. */
const live = (element: Element) => element.closest("[inert]") === null;

function moveFocus(root: HTMLElement, from: HTMLElement, move: SidebarMove): void {
  const stops = [...root.querySelectorAll<HTMLElement>(STOP)].filter(live);
  const at = stops.indexOf(from);
  const to = { previous: at - 1, next: at + 1, first: 0, last: stops.length - 1 }[move];
  stops[to]?.focus();
}

/** The header or row whose panel holds `stop`. */
function parentOf(root: HTMLElement, stop: HTMLElement): HTMLElement | null {
  const panel = stop.closest("[data-sidebar-disclosure]");
  const toggle = [...root.querySelectorAll("[aria-controls]")].find(
    (element) => element.getAttribute("aria-controls") === panel?.id,
  );
  return toggle ? (stopOf(toggle) ?? null) : null;
}

function openOrEnter(root: HTMLElement, toggle: HTMLElement): void {
  if (toggle.getAttribute("aria-expanded") !== "true") return toggle.click();
  const panel = root.ownerDocument.getElementById(toggle.getAttribute("aria-controls") ?? "");
  panel?.querySelector<HTMLElement>(STOP)?.focus();
}

function closeOrLeave(root: HTMLElement, stop: HTMLElement, toggle: HTMLElement | null): void {
  if (toggle?.getAttribute("aria-expanded") === "true") toggle.click();
  else parentOf(root, stop)?.focus();
}

/**
 * The arrow keys of a sidebar list. Up and Down go through its headers and
 * rows as they show, Home and End to the first and last. Right opens a branch,
 * then goes into it; Left closes it, then goes to what holds the row. Tab order
 * is untouched, and keys with a modifier or from a field pass through.
 *
 * A list that leaves offscreen rows out of the DOM answers `onMove` with true
 * for the moves it makes itself; the rest walk the rows that are mounted.
 */
export function moveInSidebar(
  event: KeyboardEvent<HTMLElement>,
  onMove?: (move: SidebarMove, from: HTMLElement) => boolean,
): void {
  if (event.defaultPrevented) return;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const root = event.currentTarget;
  const stop = stopOf(event.target as Element);
  // React also sends keys from what a row portals out, such as its menu.
  if (stop === null || !root.contains(event.target as Element)) return;
  const move = MOVES[event.key];
  if (move !== undefined) {
    event.preventDefault();
    if (onMove?.(move, stop) !== true) moveFocus(root, stop, move);
    return;
  }
  const toggle = toggleOf(stop);
  if (event.key === "ArrowLeft") {
    event.preventDefault();
    closeOrLeave(root, stop, toggle);
  } else if (event.key === "ArrowRight" && toggle !== null) {
    event.preventDefault();
    openOrEnter(root, toggle);
  }
}
