import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";

/**
 * Marks the control under a finger as pressed from the moment it touches.
 *
 * The theme's press layer keys on `:active`, but a browser sets `:active` on
 * touch only when its gesture recognizer shows the press: Chromium can hold
 * that back until the finger lifts, and WebKit sets it only when the page
 * listens for touchstart. This script sets `data-monokai-pressed` on the
 * pressed control at pointerdown and clears it when the pointer lifts, is
 * cancelled (the touch became a scroll), or slides more than 10px away (a
 * swipe or a drag). The theme styles the attribute exactly like `:active`.
 *
 * When a press ends, by pointer or by releasing Space or Enter on a focused
 * control, the control keeps `data-monokai-released` for a moment,
 * so under reduced motion the theme can keep its fill from fading back: a
 * transition takes its timing from the style it changes to.
 *
 * bb's phone sidebar toggle is transparent over a copy the theme draws on the
 * thread header or the content shell, so a press on it also sets
 * `data-monokai-toggle-pressed` on `<html>` for the copy to take the press.
 *
 * Private contracts: the roles and `data-*` hooks in {@link PRESSABLE}, and
 * the toggle's `[data-testid="app-sidebar-trigger-overlay"] > [data-sidebar="trigger"]`.
 */
export const PRESSED_ATTR = "data-monokai-pressed";
export const TOGGLE_PRESSED_ATTR = "data-monokai-toggle-pressed";
export const RELEASED_ATTR = "data-monokai-released";

/** Kept in step with the press rules in themes/bb-monokai.css. */
export const PRESSABLE = [
  "button",
  '[role="button"]',
  '[role="tab"]',
  '[role="option"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[data-sidebar="panel"] a[href]',
  "a[data-sidebar-thread-id]",
].join(", ");

const SIDEBAR_TOGGLE = '[data-testid="app-sidebar-trigger-overlay"] > [data-sidebar="trigger"]';

/** How far a press may slide before it counts as a swipe or drag (apple-design §10). */
const SLOP_PX = 10;

/** Covers the frame `:active` clears in, and Chromium's short hold of `:active` after a tap. */
const RELEASE_MS = 250;

interface Press {
  element: Element;
  toggle: boolean;
  x: number;
  y: number;
}

export function mountPressState({
  signal,
  document: doc = document,
}: Pick<PluginContentScriptContext, "signal"> & { document?: Document }) {
  if (signal.aborted) return () => {};
  const root = doc.documentElement;
  const presses = new Map<number, Press>();
  const released = new Map<Element, ReturnType<typeof setTimeout>>();
  /** Presses that slid away: a held mouse button keeps `:active` until it lifts. */
  const slid = new Map<number, Element>();

  function markReleased(element: Element) {
    clearTimeout(released.get(element));
    element.setAttribute(RELEASED_ATTR, "");
    released.set(
      element,
      setTimeout(() => {
        released.delete(element);
        element.removeAttribute(RELEASED_ATTR);
      }, RELEASE_MS),
    );
  }

  function release(pointerId: number) {
    const press = presses.get(pointerId);
    if (!press) return;
    presses.delete(pointerId);
    press.element.removeAttribute(PRESSED_ATTR);
    markReleased(press.element);
    if (press.toggle && ![...presses.values()].some((p) => p.toggle)) {
      root.removeAttribute(TOGGLE_PRESSED_ATTR);
    }
    if (presses.size === 0) doc.removeEventListener("pointermove", onMove, true);
  }

  function releaseAll() {
    for (const pointerId of presses.keys()) release(pointerId);
  }

  function onDown(event: PointerEvent) {
    slid.delete(event.pointerId);
    if (!event.isPrimary || event.button > 0) return;
    const target = event.target instanceof Element ? event.target.closest(PRESSABLE) : null;
    if (!target) return;
    release(event.pointerId);
    const toggle = target.matches(SIDEBAR_TOGGLE);
    presses.set(event.pointerId, { element: target, toggle, x: event.clientX, y: event.clientY });
    target.setAttribute(PRESSED_ATTR, "");
    if (toggle) root.setAttribute(TOGGLE_PRESSED_ATTR, "");
    if (presses.size === 1)
      doc.addEventListener("pointermove", onMove, { capture: true, passive: true });
  }

  function onMove(event: PointerEvent) {
    const press = presses.get(event.pointerId);
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > SLOP_PX) {
      slid.set(event.pointerId, press.element);
      release(event.pointerId);
    }
  }

  function onEnd(event: PointerEvent) {
    const element = slid.get(event.pointerId);
    if (element) {
      slid.delete(event.pointerId);
      markReleased(element);
    }
    release(event.pointerId);
  }

  /** Space and Enter press a focused control from the keyboard; mark its release too. */
  function onKeyUp(event: KeyboardEvent) {
    if (event.key !== " " && event.key !== "Enter") return;
    const target = event.target instanceof Element ? event.target.closest(PRESSABLE) : null;
    if (target) markReleased(target);
  }

  const listen = { capture: true, passive: true } as const;
  doc.addEventListener("pointerdown", onDown, listen);
  doc.addEventListener("pointerup", onEnd, listen);
  doc.addEventListener("pointercancel", onEnd, listen);
  doc.addEventListener("keyup", onKeyUp, listen);
  doc.addEventListener("dragstart", releaseAll, listen);
  doc.defaultView?.addEventListener("blur", releaseAll);

  const dispose = () => {
    releaseAll();
    for (const [element, timer] of released) {
      clearTimeout(timer);
      element.removeAttribute(RELEASED_ATTR);
    }
    released.clear();
    slid.clear();
    doc.removeEventListener("pointerdown", onDown, listen);
    doc.removeEventListener("pointerup", onEnd, listen);
    doc.removeEventListener("pointercancel", onEnd, listen);
    doc.removeEventListener("keyup", onKeyUp, listen);
    doc.removeEventListener("pointermove", onMove, true);
    doc.removeEventListener("dragstart", releaseAll, listen);
    doc.defaultView?.removeEventListener("blur", releaseAll);
  };
  signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
