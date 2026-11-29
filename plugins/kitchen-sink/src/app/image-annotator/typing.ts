/** Whether a key pressed on `target` is typing, so a bare-letter shortcut must leave it alone. */
export function isTyping(target: EventTarget | null): boolean {
  const element = target as HTMLElement | null;
  return (
    element?.isContentEditable === true ||
    element?.closest?.("input:not([type=radio]):not([type=checkbox]), textarea, select") != null
  );
}
