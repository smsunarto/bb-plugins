// Touch helpers for long-press tests. They advance fake timers: call vi.useFakeTimers() after
// any async mount and before the first hold.
import { act, fireEvent } from "@testing-library/react";
import { vi } from "vite-plus/test";

/** bb's CompactLongPressMenu hold. */
export const LONG_PRESS_MS = 700;

/** The drawer renders its content a frame or two after it opens. */
function settle() {
  act(() => {
    vi.advanceTimersByTime(300);
  });
}

/** Press `target` with a finger, `ms` long, then lift. */
export function touchPress(target: Element, ms: number) {
  fireEvent.pointerDown(target, {
    pointerId: 1,
    pointerType: "touch",
    isPrimary: true,
    clientX: 10,
    clientY: 10,
  });
  act(() => {
    vi.advanceTimersByTime(ms);
  });
  fireEvent.pointerUp(target, { pointerId: 1, pointerType: "touch", isPrimary: true });
  settle();
}

/** Hold `target` past the long press, then lift. */
export function touchHold(target: Element) {
  touchPress(target, LONG_PRESS_MS);
}

/** A quick tap: its own pointerdown ends the hold's click suppression, then the click. */
export function touchTap(target: Element) {
  act(() => {
    fireEvent.pointerDown(target, { pointerId: 2, pointerType: "touch", isPrimary: true });
    fireEvent.pointerUp(target, { pointerId: 2, pointerType: "touch", isPrimary: true });
    fireEvent.click(target);
  });
  settle();
}

/** The topmost open drawer. */
export function openDrawer(): HTMLElement | null {
  const drawers = document.querySelectorAll<HTMLElement>(
    '[data-persistent-drawer-content][data-state="open"]',
  );
  return drawers[drawers.length - 1] ?? null;
}

/** A drawer's visible header, the first element of its content when it is not a row. */
export function drawerHeader(drawer: HTMLElement): HTMLElement | null {
  const first = drawer.querySelector("h2")?.nextElementSibling?.firstElementChild;
  return first instanceof HTMLElement && first.getAttribute("role") !== "menuitem" ? first : null;
}

export function drawerRows(drawer: HTMLElement): HTMLElement[] {
  return [...drawer.querySelectorAll<HTMLElement>('[role="menuitem"]')];
}

/** The backdrop behind the topmost drawer. */
export function drawerBackdrop(): HTMLElement | null {
  const backdrops = document.querySelectorAll<HTMLElement>(
    '[data-persistent-drawer-backdrop][data-state="open"]',
  );
  return backdrops[backdrops.length - 1] ?? null;
}
