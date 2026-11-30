/**
 * The few inline styles the editor sets on its own elements outside React's render, so a change
 * that only hides or holds the editor costs no render.
 */

/** Hides the editor while its image is on the way, or shows it again. */
export function setHidden(element: HTMLElement, hidden: boolean): void {
  element.style.opacity = hidden ? "0" : "";
}

/** Holds `element` at `height` CSS pixels, or lets it follow its container again with null. */
export function holdHeight(element: HTMLElement, height: number | null): void {
  element.style.height = height === null ? "" : `${height}px`;
}
