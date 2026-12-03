// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/keyboard.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import { inTextField } from "./textField";

/**
 * Focus rings show only after the keyboard moves focus (yoji's input mode). Chromium also rings a button you clicked
 * as soon as any key is pressed, so a hotkey would ring the control clicked before. The page root carries
 * `data-pointer` from the last click until a key moves focus (Tab, or arrows and J/K moving it in a menu or list), and
 * `data-input` naming the last input; styles.css gates rings and keyboard-opened popover motion on them. Clicks count
 * on the root only; keys count on the whole document, as yoji's window listener did, so a Tab from bb's sidebar into
 * the page rings its first control. Capture phase throughout. Returns the uninstaller.
 */
export function installInputMode(root: HTMLElement): () => void {
  let keyMoved = false;
  let settle: ReturnType<typeof setTimeout> | undefined;
  const onInput = (e: Event): void => {
    const key = e.type === "keydown";
    root.dataset.input = key ? "key" : "pointer";
    if (!key) return void (root.dataset.pointer = "");
    if ((e as KeyboardEvent).key === "Tab") delete root.dataset.pointer;
    keyMoved = true;
    clearTimeout(settle);
    settle = setTimeout(() => (keyMoved = false));
  };
  const onFocusIn = (e: FocusEvent): void => {
    if (keyMoved && !inTextField(e.target)) delete root.dataset.pointer;
  };
  const doc = root.ownerDocument;
  doc.addEventListener("keydown", onInput, true);
  root.addEventListener("pointerdown", onInput, true);
  root.addEventListener("focusin", onFocusIn, true);
  return () => {
    clearTimeout(settle);
    doc.removeEventListener("keydown", onInput, true);
    root.removeEventListener("pointerdown", onInput, true);
    root.removeEventListener("focusin", onFocusIn, true);
  };
}
