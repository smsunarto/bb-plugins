/**
 * DOM hack: the row above a side chat's composer, where bb differs from the main thread's.
 *
 * - A new side chat: bb's new-thread composer offers project, environment and branch pickers there.
 *   A side chat always runs where its parent does, so they are removed, `!important` so that no
 *   stylesheet loaded later brings one back, and `side-chat-tray.tsx` adds plain labels instead.
 *   The other end of the row, which holds session options, is left alone.
 * - An opened side chat, on a phone: bb leaves its end of the row empty, where a thread's names
 *   the environment. The name is written there, or the row is removed when nothing is in it.
 *
 * Depends on bb's `[data-new-thread-footer]` and `[data-follow-up-composer-footer]`, on each
 * holding two groups, on the label of bb's permission button in the second, and on `aria-busy` on
 * the composer's submit button while it sends. CSS only.
 */
const STYLE_ATTR = "data-ks-side-chat-composer-style";
const OPENED = "[data-ks-side-chat-opened]";
const NAMED = "[data-ks-side-chat-environment]";
const FOOTER = "[data-follow-up-composer-footer]";

/** The environment's name, as a CSS string. */
export const ENVIRONMENT_LABEL_VAR = "--ks-side-chat-environment";

const STYLE_CSS = `
[data-ks-side-chat-composer] [data-new-thread-footer] > div:first-child {
  display: none !important;
}
@media (width < 48rem) {
  /* t3-composer shows this row while the composer has focus, which sending takes away. */
  [data-ks-side-chat-composer] :has([data-promptbox-submit-action][aria-busy="true"])
    > [data-new-thread-footer] {
    display: flex !important;
  }
  ${NAMED} ${FOOTER} > div:first-child:empty::after {
    content: var(${ENVIRONMENT_LABEL_VAR});
    min-width: 0;
    padding-inline: 0.5rem;
    overflow: hidden;
    color: var(--muted-foreground);
    font-weight: 500;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* t3-composer hides bb's permission button here and shows its own in the card. */
  ${OPENED}:not(${NAMED}) [data-t3-permission-host]
    ${FOOTER}:has(> div:first-child:empty):not(:has(> div:last-child > :not([aria-label="Permission mode"]))) {
    display: none !important;
  }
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
