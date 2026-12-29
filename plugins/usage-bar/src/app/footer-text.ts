import { chipText, isMarked, USUAL_TEXT } from "./chip-text.ts";
import type { ResetStore, ResetView } from "./reset-store.ts";

/** The footer item and the icon it draws share this name. */
export const RESET_ITEM_ID = "codex-reset";
export const RESET_ICON = "usage-bar/codex-reset";

const KEY = "plugin:usage-bar/codex-reset";

/* workaround:usage-bar/footer-text begin */
/** bb's icon button with a mouse, its smallest. */
const ICON_REM = 1.75;
const PADDING_REM = 0.3125;
/** A little over the widest average character of the chip's 12px medium text in SF Pro, that of "Reset 100%". */
const CHARACTER_REM = 0.45;
/** The marking glyph and its gap. */
const GLYPH_REM = 1.25;

/**
 * bb draws a footer item as a square icon button. The chip is an icon whose
 * component holds text, so it stays bb's own button, with bb's tooltip, focus
 * ring, order and "Hide from footer". These rules only let that one button be
 * as wide as its text. They depend on bb 0.52.1's `[data-sidebar="footer"]`
 * row, its `[data-footer-item]` cells and `[data-icon-root]`. If those change,
 * the text stays hidden and a plain icon with the same details is left.
 *
 * bb fits as many items as there are icon widths in the row, so the row gives
 * up the chip's extra width. That width follows from the words, never from
 * whether the chip is in the row: if it did, folding the chip into More would
 * make room for it again, and it would flicker. The glyph takes room only when
 * it says something, on an old or missing reading, so a countdown and two
 * icons fit bb's narrowest sidebar.
 *
 * `:where()` keeps these rules weaker than a theme's, because Monokai stacks
 * the footer in a column on phones and draws the chip as a tile there. Both
 * still win over bb's own classes, which are in a cascade layer.
 */
const shown = (chipRem: number) => `
:where([data-sidebar="footer"] > [data-sidebar="menu"] > [data-sidebar="menu-item"]) > [data-sidebar="menu"] {
  width: calc(100% - ${(chipRem - ICON_REM).toFixed(3)}rem);
}
[data-footer-item="${KEY}"] {
  --usage-bar-reset-long: block;
  --usage-bar-reset-glyph: none;
}
:where([data-footer-item="${KEY}"]) > [data-sidebar="menu-button"] {
  width: auto;
  max-width: ${chipRem.toFixed(3)}rem;
  padding-inline: ${PADDING_REM}rem;
}
:where([data-footer-item="${KEY}"] > [data-sidebar="menu-button"]) > [data-icon-root] {
  width: auto;
  min-width: 0;
  height: auto;
  flex-shrink: 1;
  opacity: 1;
}
`;

/**
 * Registration is fixed at load, so the setting hides the item wherever bb
 * lists it: the row, the editor behind "Customize footer", and the More menu,
 * which is a drawer on phones. Each `:has()` stays inside one of those.
 */
const HIDDEN = `
[data-footer-item="${KEY}"],
[data-footer-more-item="${KEY}"],
[data-testid="sidebar-footer-customize-inline"] li:has(> [data-footer-icon="${KEY}"]),
:is([role="menu"], [data-persistent-drawer-content]) [role="menuitem"]:has([data-icon="${RESET_ICON}"]) {
  display: none;
}
`;

/** The footer's styles for what the chip now shows. */
export function footerCss(view: ResetView): string {
  if (view.status === "off") return HIDDEN;
  const characters = (chipText(view) ?? USUAL_TEXT).long.length;
  const glyph = isMarked(view) ? GLYPH_REM : 0;
  return shown(2 * PADDING_REM + characters * CHARACTER_REM + glyph);
}

/** Keeps the footer's styles in step with the setting until `signal` aborts. */
export function mountFooterText(document: Document, store: ResetStore, signal: AbortSignal): void {
  if (signal.aborted) return;
  const style = document.createElement("style");
  style.setAttribute("data-usage-bar-footer", "");
  const update = () => {
    const css = footerCss(store.getView());
    if (style.textContent !== css) style.textContent = css;
  };
  update();
  const unsubscribe = store.subscribe(update);
  document.head.append(style);
  signal.addEventListener(
    "abort",
    () => {
      unsubscribe();
      style.remove();
    },
    { once: true },
  );
}
/* workaround:usage-bar/footer-text end */
