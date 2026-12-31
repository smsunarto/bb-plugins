import { isImeComposing, isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";

/** How long after a composition ends Safari may still send the keydown that ended it. */
const SAFARI_POST_COMPOSITION_KEYDOWN_WINDOW_MS = 500;

export function isIPadOSWebKit(): boolean {
  if (typeof navigator === "undefined") return false;
  const isAppleWebKit =
    /Apple Computer/u.test(navigator.vendor) && /\bAppleWebKit\//u.test(navigator.userAgent);
  const isIPad =
    navigator.platform === "iPad" ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 2);
  return isAppleWebKit && isIPad;
}

function isHardwareEnter(event: KeyboardEvent): boolean {
  return isNonImeKey(event, "Enter") && (event.code === "Enter" || event.code === "NumpadEnter");
}

/**
 * Tells one editor's key presses apart where the browser does not. An iPad reports a touch pointer
 * with a hardware keyboard too, where Enter should still send, and Safari sends the Enter that
 * ended a composition once more as if it were a plain one.
 */
export class EditorKeys {
  /** Whether the last key was Cmd/Ctrl+Shift+V. */
  private isPlainPaste = false;
  private compositionEndedAt = Number.NEGATIVE_INFINITY;
  private readonly endedComposition = new WeakSet<KeyboardEvent>();
  private readonly isIPad = isIPadOSWebKit();

  /** A key was let go, or the editor lost focus. */
  released() {
    this.isPlainPaste = false;
  }

  /** Whether this paste is to be of bare text. */
  takePlainPaste(): boolean {
    const { isPlainPaste } = this;
    this.isPlainPaste = false;
    return isPlainPaste;
  }

  compositionEnded(event: CompositionEvent) {
    this.compositionEndedAt = event.timeStamp;
  }

  /** Whether `event` only ended a composition, so it does nothing more. */
  hasEndedComposition(event: KeyboardEvent): boolean {
    return this.endedComposition.has(event);
  }

  /** Notes a keydown before the editor handles it. True for Enter on an iPad's own keyboard. */
  pressed(
    event: KeyboardEvent,
    { isEditable, isComposing }: { isEditable: boolean; isComposing: boolean },
  ): boolean {
    this.isPlainPaste =
      (event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === "v";
    if (!isEditable || !this.isIPad || isComposing) return false;
    if (!isHardwareEnter(event) || isImeComposing(event)) return false;
    const sinceComposition = Math.abs(event.timeStamp - this.compositionEndedAt);
    if (sinceComposition >= SAFARI_POST_COMPOSITION_KEYDOWN_WINDOW_MS) return true;
    this.compositionEndedAt = Number.NEGATIVE_INFINITY;
    this.endedComposition.add(event);
    return false;
  }
}
