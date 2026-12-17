/** Pointer travel uses the same CSS-pixel threshold as Compare's pan capture.
 * Keyboard and accessibility clicks have no pointer sequence or click count.
 */
export function compareActivation(
  {
    detail,
    metaKey,
    ctrlKey,
    altKey,
    shiftKey,
  }: Pick<MouseEvent, "detail" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  travel: number,
) {
  if (metaKey || ctrlKey || altKey || shiftKey) return "ignore";
  if (detail === 0) return "open";
  return detail === 1 && travel <= 4 ? "defer" : "ignore";
}
