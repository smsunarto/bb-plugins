/**
 * DOM hack: two places where bb draws a side chat's composer unlike the main thread's.
 *
 * - The tray above a new side chat's composer. bb's new-thread composer offers a project and an
 *   environment picker there, and has no prop to lock them. A side chat always runs where its
 *   parent does, so these rules turn both pickers into the plain labels a thread's composer
 *   shows: the buttons are hidden, which also takes them out of the tab order, and only their
 *   icon and text stay visible, spaced as the thread composer spaces its labels.
 * - The band behind the composer in bb's own Side chat tab, which bb paints in the sidebar's
 *   color. bb exposes no setting for it.
 *
 * Depends on bb's `[data-new-thread-footer]`, its first group and the `data-promptbox-*-control`
 * buttons in it, on Monokai's `.monokai-project-clear` and `[data-monokai-project-icon]`, and on
 * `[data-surface-tone]` inside bb's `side-chat` plugin. CSS only.
 */
const STYLE_ATTR = "data-ks-side-chat-composer-style";
const COMPOSER = "[data-ks-side-chat-composer]";
const PLACE = `${COMPOSER} [data-new-thread-footer] > div:first-child`;

/** The environment's name, as a CSS string: what the thread composer shows in the same place. */
export const ENVIRONMENT_LABEL_VAR = "--ks-side-chat-environment";

const STYLE_CSS = `
${PLACE} {
  pointer-events: none;
}
${PLACE} > button {
  visibility: hidden;
  font-weight: 400;
}
${PLACE} > button > span,
${PLACE} > button [data-monokai-project-icon] {
  visibility: visible;
}
${PLACE} > [data-promptbox-project-control] > span > span {
  margin-inline-start: 0.125rem;
}
${PLACE} .monokai-project-clear,
${PLACE} > [data-promptbox-shrinkable-control],
[data-ks-side-chat-composer="no-environment"] [data-new-thread-footer] [data-promptbox-icon-only-control] {
  display: none;
}
${PLACE} > [data-promptbox-icon-only-control] {
  width: auto;
}
/* bb shows the branch name here on a phone, with an !important display. */
${PLACE} > [data-promptbox-icon-only-control] [data-promptbox-full-label] {
  position: absolute;
  visibility: hidden;
}
${PLACE} > [data-promptbox-icon-only-control] > span::after {
  content: var(${ENVIRONMENT_LABEL_VAR}, "");
  margin-inline-start: 0.625rem;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* On a phone the thread composer names only the environment, closer to its icon. */
@media (width < 48rem) {
  ${PLACE} > [data-promptbox-project-control] {
    display: none;
  }
  ${PLACE} > [data-promptbox-icon-only-control] {
    font-weight: 500;
  }
  ${PLACE} > [data-promptbox-icon-only-control] > span::after {
    margin-inline-start: 0;
  }
}
[data-bb-plugin="side-chat"] [data-surface-tone="sidebar"] {
  --sidebar: var(--background);
}
`;

export function mountSideChatComposerStyles(doc: Document, signal: AbortSignal): () => void {
  const style = doc.createElement("style");
  style.setAttribute(STYLE_ATTR, "");
  style.textContent = STYLE_CSS;
  doc.head.append(style);
  const dispose = () => {
    signal.removeEventListener("abort", dispose);
    style.remove();
  };
  if (signal.aborted) dispose();
  else signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
