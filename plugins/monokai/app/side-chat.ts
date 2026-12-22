/**
 * bb's own Side chat tab paints the band behind its composer in the sidebar's color. The main
 * thread's composer sits on the page, so this one does too.
 *
 * Depends on `[data-surface-tone="sidebar"]` inside bb's `side-chat` plugin. bb has no setting
 * for it.
 */
export const SIDE_CHAT_CSS = `
[data-bb-plugin="side-chat"] [data-surface-tone="sidebar"] {
  --sidebar: var(--background);
}
`;
