// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/keyboard.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import { inTextField } from "./textField";

/**
 * Focus rings show only after the keyboard moves focus (yoji's input mode). Chromium also rings a button you clicked
 * as soon as any key is pressed, so a hotkey would ring the control clicked before. The page root carries
 * `data-pointer` from the last click until a key moves focus (Tab, or arrows and J/K moving it in a menu or list), and
 * `data-input` naming the last input; styles.css gates rings and keyboard-opened popover motion on them.
 *
 * Clicks and keys count on the root, capture phase. A Tab anywhere in the document counts too, so a Tab from bb's
 * sidebar into the page rings its first control; other keys outside the page are ignored. Attributes are written only
 * when they change. A popover whose entrance starts while the keyboard leads is marked `data-still`, which turns its
 * animation off for good, so its motion follows the interaction that opened it and a later click never replays it.
 * Returns the uninstaller.
 */
export function installInputMode(root: HTMLElement): () => void {
  /** When a key last went to the page (event time), so a focus move it caused clears the click mark. */
  let keyAt = -Infinity;
  const mark = (input: "key" | "pointer", pointer: boolean): void => {
    if (root.dataset.input !== input) root.dataset.input = input;
    if (pointer !== "pointer" in root.dataset) {
      if (pointer) root.dataset.pointer = "";
      else delete root.dataset.pointer;
    }
  };
  const onPointer = (): void => mark("pointer", true);
  const onKey = (e: KeyboardEvent): void => {
    keyAt = e.timeStamp;
    mark("key", e.key !== "Tab" && "pointer" in root.dataset);
  };
  const onTab = (e: KeyboardEvent): void => {
    if (e.key === "Tab") mark("key", false);
  };
  const onFocusIn = (e: FocusEvent): void => {
    if (e.timeStamp - keyAt < KEY_MOVE_MS && !inTextField(e.target)) mark("key", false);
  };
  const onAnimationStart = (e: AnimationEvent): void => {
    const el = e.target as HTMLElement;
    if (root.dataset.input === "key" && el.classList.contains("pop")) el.dataset.still = "";
  };
  const doc = root.ownerDocument;
  doc.addEventListener("keydown", onTab, true);
  root.addEventListener("keydown", onKey, true);
  root.addEventListener("pointerdown", onPointer, true);
  root.addEventListener("focusin", onFocusIn, true);
  root.addEventListener("animationstart", onAnimationStart, true);
  return () => {
    doc.removeEventListener("keydown", onTab, true);
    root.removeEventListener("keydown", onKey, true);
    root.removeEventListener("pointerdown", onPointer, true);
    root.removeEventListener("focusin", onFocusIn, true);
    root.removeEventListener("animationstart", onAnimationStart, true);
  };
}

/** How long after a key a focus change still counts as the key's doing (a menu moves focus in the same frame). */
const KEY_MOVE_MS = 50;
