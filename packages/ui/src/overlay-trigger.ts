import { useEffect, type MouseEvent } from "react";
import { cn } from "./utils";

const OVERLAY_TRIGGER_CLASS_NAME = "select-none";

type OverlayTriggerClassNameResolver = (className?: string) => string;

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

export const getOverlayTriggerClassName: OverlayTriggerClassNameResolver = (className) =>
  cn(OVERLAY_TRIGGER_CLASS_NAME, className);

function isKeyboardInputElement(element: Element): element is HTMLElement {
  if (element instanceof HTMLTextAreaElement) return true;
  if (element instanceof HTMLInputElement) {
    return !element.disabled && !element.readOnly && !NON_TEXT_INPUT_TYPES.has(element.type);
  }
  if (!(element instanceof HTMLElement)) return false;

  return element.isContentEditable || element.closest("[contenteditable='true']") !== null;
}

export function blurActiveKeyboardInputWithin(container: Element | null): void {
  if (typeof document === "undefined") return;

  const activeElement = document.activeElement;
  if (!activeElement || !isKeyboardInputElement(activeElement)) return;
  if (container !== null && !container.contains(activeElement)) return;

  activeElement.blur();
}

export function blurActiveKeyboardInputBeforeOverlayOpen(): void {
  blurActiveKeyboardInputWithin(null);
}

export function blurActiveKeyboardInputBeforeOverlayClose(): void {
  blurActiveKeyboardInputWithin(null);
}

export function preventOverlayTriggerSelection(event: MouseEvent): void {
  event.preventDefault();
}

// bb 0.52+ tracks the last input once per page and shares it here (shared-ui's
// overlay-trigger.ts). On an older bb, this bundle tracks it itself, but only
// while a trigger that reads it is mounted, so an idle import costs no listeners.
const INPUT_MODALITY = Symbol.for("bb.overlay-trigger.input-modality");
type InputModality = { lastInputWasKeyboard: boolean };
type ModalityDocument = Document & { [INPUT_MODALITY]?: InputModality };

const fallbackModality: InputModality = { lastInputWasKeyboard: false };
let fallbackDocument: Document | null = null;
let fallbackUsers = 0;

function sharedModality(): InputModality | undefined {
  if (typeof document === "undefined") return undefined;
  return (document as ModalityDocument)[INPUT_MODALITY];
}

function markKeyboard(): void {
  fallbackModality.lastInputWasKeyboard = true;
}

function markPointer(): void {
  fallbackModality.lastInputWasKeyboard = false;
}

function releaseFallback(): void {
  fallbackUsers -= 1;
  if (fallbackUsers > 0 || fallbackDocument === null) return;
  fallbackDocument.removeEventListener("keydown", markKeyboard, { capture: true });
  fallbackDocument.removeEventListener("pointerdown", markPointer, { capture: true });
  fallbackDocument = null;
  // Keep the last reading: a trigger replaced in the same commit (Enter swaps it for a successor
  // that takes focus) must still see the keydown that replaced it.
}

/** Tracks input modality until the returned release runs; idempotent release. */
function retainInputModality(): () => void {
  if (typeof document === "undefined" || sharedModality() !== undefined) return () => {};
  fallbackUsers += 1;
  if (fallbackDocument === null) {
    fallbackDocument = document;
    document.addEventListener("keydown", markKeyboard, { capture: true });
    document.addEventListener("pointerdown", markPointer, { capture: true });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseFallback();
  };
}

/** Keeps `isLastInputKeyboard()` current while the calling component is mounted. */
export function useInputModalityTracking(): void {
  useEffect(retainInputModality, []);
}

export function isLastInputKeyboard(): boolean {
  return (sharedModality() ?? fallbackModality).lastInputWasKeyboard;
}
