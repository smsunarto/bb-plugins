import { isImeComposing } from "@bb-plugins/ui/lib/ime-keyboard";
import { currentPlatform } from "../model-picker/model-shortcuts";

type KeyPress = Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode"
>;

/** Cmd+S on a Mac, Ctrl+S elsewhere. */
export function isTemplateShortcut(event: KeyPress, platform = currentPlatform()): boolean {
  if (isImeComposing(event) || event.altKey || event.shiftKey) return false;
  const isHeld = platform === "mac" ? event.metaKey : event.ctrlKey;
  const isOtherHeld = platform === "mac" ? event.ctrlKey : event.metaKey;
  if (!isHeld || isOtherHeld) return false;
  return event.key.toLowerCase() === "s" || event.code === "KeyS";
}
