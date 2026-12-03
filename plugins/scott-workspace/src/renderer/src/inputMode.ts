// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/keyboard.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import { PAGE_ROOT } from "./splitBridge";
import { inTextField } from "./textField";

/** A key or click meant for the Workspace page: on the page or its layers, or with nothing in particular focused. */
export const forPage = (target: EventTarget | null): boolean =>
  target === document.body ||
  target === document.documentElement ||
  (typeof (target as Element | null)?.closest === "function" &&
    !!(target as Element).closest(PAGE_ROOT));

/**
 * yoji's input mode, marked on the page root for styles.css:
 *
 * - `data-input` names the input that last reached the page: a click on it, or a key meant for it (forPage, so a
 *   shortcut typed with nothing focused counts). A popover's entrance plays only when a click opened it; one whose
 *   entrance starts while the keyboard leads is marked `data-still`, which keeps it still for good, so a later click
 *   never replays it.
 * - `data-pointer` holds from a click on the page until the browser itself shows focus (`:focus-visible` on a focus
 *   change: Tab, or a key moving focus in a menu). It gates the rings, because Chromium also rings a clicked control
 *   as soon as any key is pressed. A text field always shows focus, so focusing one leaves the mark alone.
 *
 * Attributes are written only when they change. Returns the uninstaller.
 */
export function installInputMode(root: HTMLElement): () => void {
  const mark = (input: "key" | "pointer"): void => {
    if (root.dataset.input !== input) root.dataset.input = input;
  };
  const onKey = (e: KeyboardEvent): void => {
    if (forPage(e.target)) mark("key");
  };
  const onPointer = (): void => {
    mark("pointer");
    if (!("pointer" in root.dataset)) root.dataset.pointer = "";
  };
  const onFocusIn = (e: FocusEvent): void => {
    const el = e.target as Element;
    if ("pointer" in root.dataset && !inTextField(el) && el.matches(":focus-visible"))
      delete root.dataset.pointer;
  };
  const onAnimationStart = (e: AnimationEvent): void => {
    const el = e.target as HTMLElement;
    if (root.dataset.input === "key" && el.classList.contains("pop")) el.dataset.still = "";
  };
  const doc = root.ownerDocument;
  doc.addEventListener("keydown", onKey, true);
  root.addEventListener("pointerdown", onPointer, true);
  root.addEventListener("focusin", onFocusIn, true);
  root.addEventListener("animationstart", onAnimationStart, true);
  return () => {
    doc.removeEventListener("keydown", onKey, true);
    root.removeEventListener("pointerdown", onPointer, true);
    root.removeEventListener("focusin", onFocusIn, true);
    root.removeEventListener("animationstart", onAnimationStart, true);
  };
}
