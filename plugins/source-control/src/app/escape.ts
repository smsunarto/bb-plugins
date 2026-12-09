/**
 * Escape for Source Control's own confirm rows and panels.
 *
 * bb leaves a plugin page on an Escape that nothing claimed, and it sees the
 * key before a React handler can stop it. So one capture listener on window
 * claims Escape for the innermost open layer (the last one opened): a modal
 * layer wherever focus is, any other only while focus is inside it. A Radix
 * overlay (the shadcn menus, selects, popovers and dialogs, and bb's own
 * pickers such as the new-thread composer's) handles its Escape itself and
 * marks it handled, so while one is open these layers wait for the next
 * Escape. When a layer closes, focus goes back to what had it before the
 * layer opened, or to the control drawn in its place, if focus would
 * otherwise be lost.
 */
import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

type Layer = {
  scope: RefObject<Element | null>;
  escape: RefObject<() => void>;
  modal: boolean;
};

const layers: Layer[] = [];
/**
 * The last two elements to take focus, held weakly so detached DOM trees are
 * never retained. A layer that takes focus as it mounts, or whose trigger
 * unmounts, finds its opener here: a removed element fires no focusout.
 */
let focused: WeakRef<Element> | null = null;
let focusedBefore: WeakRef<Element> | null = null;
let mountedLayers = 0;

const deref = (ref: WeakRef<Element> | null): Element | null => ref?.deref() ?? null;

/** Open Radix overlays (the plugin's and bb's). Static non-popup menus/listboxes without data-state="open" are excluded. */
const RADIX_OVERLAY =
  "[data-radix-popper-content-wrapper], [role=menu][data-state=open], [role=listbox][data-state=open], [role=dialog][data-state=open], [data-radix-menu-content][data-state=open], [data-radix-select-content][data-state=open]";
const ROOT = "[data-bb-plugin='source-control']";

/**
 * A tooltip is not an overlay: Escape goes past it to the layer it decorates.
 * Nor is one that holds (or is) a registered layer: a dialog that registered
 * itself here, or a sheet of bb's that hosts the plugin. Open Radix overlays
 * rendered inside a layer (such as ThreadChat's pickers inside AskPanel) DO
 * count so Radix closes them before the enclosing layer closes.
 */
function radixOverlayOpen(): boolean {
  for (const node of document.querySelectorAll(RADIX_OVERLAY)) {
    if (node.querySelector("[role=tooltip]")) continue;
    if (
      layers.some(
        (layer) =>
          layer.scope.current &&
          (node === layer.scope.current || node.contains(layer.scope.current)),
      )
    )
      continue;
    return true;
  }
  return false;
}

function onKeyDown(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
  if (layers.length === 0 || radixOverlayOpen()) return;
  const target = event.target instanceof Node ? event.target : null;
  for (let index = layers.length - 1; index >= 0; index--) {
    const layer = layers[index]!;
    const node = layer.scope.current;
    if (!layer.modal && !(node && target && node.contains(target))) continue;
    event.preventDefault();
    event.stopPropagation();
    layer.escape.current();
    return;
  }
}

function onFocusIn(event: FocusEvent) {
  if (!(event.target instanceof Element) || event.target === deref(focused)) return;
  focusedBefore = focused;
  focused = new WeakRef(event.target);
}

function retainListeners(): () => void {
  if (mountedLayers++ === 0) {
    // Capture: bb's own Escape must not see a claimed key first.
    window.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("focusin", onFocusIn, true);
  }
  return () => {
    if (--mountedLayers === 0) {
      window.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("focusin", onFocusIn, true);
      focused = null;
      focusedBefore = null;
    }
  };
}

let pages = 0;

/**
 * Bubble phase on document: after every handler inside the page and every
 * Radix overlay (they handle Escape at document capture and mark it). It
 * stops the key short of window, where bb's Back to app (`app.back`)
 * listens, without marking it: other document listeners, such as
 * Agentation's toolbar, skip a marked key and may be added after this one.
 */
function keepPage(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
  const target = event.target;
  const onPage =
    target === document.body ||
    target === document.documentElement ||
    (target instanceof Element && target.closest(ROOT) !== null);
  if (onPage) event.stopPropagation();
}

/**
 * While the Source Control page is open, an Escape nothing else claimed
 * stays on it rather than going back to the app, when focus is on the page,
 * its sidebar, or nowhere. Back to app stays a click away in bb's sidebar.
 */
export function useKeepPageOnEscape() {
  useEffect(() => {
    if (pages++ === 0) document.addEventListener("keydown", keepPage);
    return () => {
      if (--pages === 0) document.removeEventListener("keydown", keepPage);
    };
  }, []);
}

/** Test-only: forget every layer and the listeners' state. */
export function resetEscapeLayers() {
  layers.length = 0;
  focused = null;
  focusedBefore = null;
}

/**
 * Claims Escape for `scope` while `open`, calling `onEscape`. Modal layers
 * claim it wherever focus is. Called unconditionally, so focus history is
 * tracked before the layer opens.
 */
export function useEscapeLayer(
  scope: RefObject<Element | null>,
  onEscape: () => void,
  { open = true, modal = false }: { open?: boolean; modal?: boolean } = {},
) {
  const escape = useRef(onEscape);
  useLayoutEffect(() => {
    escape.current = onEscape;
  });
  useLayoutEffect(retainListeners, []);
  useLayoutEffect(() => {
    if (!open) return undefined;
    const node = scope.current;
    const opener =
      [document.activeElement, deref(focused), deref(focusedBefore)].find(
        (each) => each && each !== document.body && !node?.contains(each),
      ) ?? null;
    const layer: Layer = { scope, escape, modal };
    layers.push(layer);
    return () => {
      const index = layers.indexOf(layer);
      if (index !== -1) layers.splice(index, 1);
      // After the commit: the opener may be disabled, inert behind a modal
      // dialog, or replaced until then.
      queueMicrotask(() => {
        if (!opener || !focusLost(node)) return;
        (opener.isConnected ? (opener as HTMLElement) : successor(opener))?.focus();
      });
    };
  }, [open, modal, scope]);
}

function focusLost(scope: Element | null): boolean {
  const now = document.activeElement;
  if (!now || now === document.body || !now.isConnected) return true;
  if (!scope?.isConnected || !scope.contains(now)) return false;
  // A scope may wrap its own trigger (the send tray), which stays visible
  // and keeps focus; anything else inside a closed layer is hidden.
  return typeof now.checkVisibility !== "function" || !now.checkVisibility();
}

/** The control drawn in place of `gone`: the one Source Control control with its tag and label. */
function successor(gone: Element): HTMLElement | null {
  const label = gone.getAttribute("aria-label");
  const text = gone.textContent?.trim();
  const tag = gone.tagName.toLowerCase();
  const matches = [...document.querySelectorAll<HTMLElement>(`${ROOT} ${tag}`)].filter((node) =>
    label ? node.getAttribute("aria-label") === label : node.textContent?.trim() === text,
  );
  return matches.length === 1 ? matches[0]! : null;
}

const FOCUSABLE =
  "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1']), [contenteditable='true']";

/**
 * Keeps keyboard focus inside a dialog that is not on the top layer, where
 * the page behind stays focusable. bb's own pickers, portaled outside, may
 * take focus; anything else on the page sends it back into the dialog, to
 * the end it left from.
 */
export function useFocusContainment(scope: RefObject<Element | null>, open = true) {
  useEffect(() => {
    if (!open) return undefined;
    let backwards = false;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Tab") backwards = event.shiftKey;
    };
    const onFocusIn = (event: FocusEvent) => {
      const node = scope.current;
      const target = event.target;
      if (!node || !(target instanceof Element) || node.contains(target)) return;
      if (target.closest(RADIX_OVERLAY)) return;
      // The first (or last) that really takes focus: a match may be hidden.
      const focusable = [...node.querySelectorAll<HTMLElement>(FOCUSABLE)];
      for (const candidate of backwards ? focusable.toReversed() : focusable) {
        candidate.focus();
        if (document.activeElement === candidate) return;
      }
      (node as HTMLElement).focus();
    };
    window.addEventListener("keydown", onKey, true);
    document.addEventListener("focusin", onFocusIn, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      document.removeEventListener("focusin", onFocusIn, true);
    };
  }, [open, scope]);
}
