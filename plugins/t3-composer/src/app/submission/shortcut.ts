import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import type { ExperimentalShortcutPresentation } from "@get-bb/plugin-sdk/app";

const MODIFIER_SHORTCUT_PATTERN = /\b(meta|control|ctrl|cmd|command|mod)\b|⌘/iu;

export type DispatchKeyEventLike = Pick<
  KeyboardEvent,
  "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode"
>;

/**
 * True when the user's primary send shortcut already requires Cmd/Ctrl+Enter,
 * in which case background fire / send-and-advance moves to Cmd/Ctrl+Shift+Enter.
 */
export function doesPrimarySubmitRequireModifier(
  shortcut: ExperimentalShortcutPresentation | undefined,
): boolean {
  if (!shortcut) return false;
  return (
    MODIFIER_SHORTCUT_PATTERN.test(shortcut.ariaKeyshortcuts) ||
    MODIFIER_SHORTCUT_PATTERN.test(shortcut.label)
  );
}

/**
 * Matches Cmd/Ctrl+Enter (or Cmd/Ctrl+Shift+Enter when primary submit already
 * requires Cmd/Ctrl+Enter) for background fire and send-and-advance.
 */
export function isDispatchShortcutEvent(
  event: DispatchKeyEventLike,
  options: { primaryRequiresModifier: boolean },
): boolean {
  if (!isNonImeKey(event, "Enter")) return false;
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return false;
  return options.primaryRequiresModifier ? event.shiftKey : !event.shiftKey;
}

export function dispatchShortcutLabel(primaryRequiresModifier: boolean, isMac: boolean): string {
  if (isMac) return primaryRequiresModifier ? "⌘⇧↵" : "⌘↵";
  return primaryRequiresModifier ? "Ctrl+Shift+Enter" : "Ctrl+Enter";
}
