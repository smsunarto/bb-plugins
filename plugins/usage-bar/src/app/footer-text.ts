import type { ResetStore, ResetView } from "./reset-store.ts";

/** The footer item and the icon it draws share this name. */
export const RESET_ITEM_ID = "codex-reset";
export const RESET_ICON = "usage-bar/codex-reset";

/* workaround:usage-bar/footer-text begin */
const KEY = "plugin:usage-bar/codex-reset";
const CELL = `[data-footer-item="${KEY}"]`;
const MENU = `:is([role="menu"], [data-persistent-drawer-content])`;
const MENU_ITEM = `[role="menuitem"]:has([data-icon="${RESET_ICON}"])`;

/** bb's icon button with a mouse, its smallest. */
const ICON_REM = 1.75;
/** The small Badge without its words: padding, edge, glyph and gap. */
const CHIP_REM = 1.625;
/** A little over the widest average character of the chip's words in SF Pro, that of "Reset 59m". */
const CHARACTER_EM = 0.6;

/**
 * bb draws a footer item as a square icon button. The chip is an icon whose
 * component holds a Badge, so it stays bb's own button, with bb's tooltip, order
 * and "Hide from footer". These rules give that one button the Badge's size and
 * round ends, so bb's hover, open and focus styles follow the chip's edge; its
 * `::after` keeps the tap area as tall as an icon's, or 44px on touch. They
 * depend on bb 0.52.1's `[data-sidebar="footer"]` row, its `[data-footer-item]`
 * cells and `[data-icon-root]`. If those change, the Badge stays hidden and a
 * plain icon with the same details is left.
 *
 * bb fits as many items as there are icon widths in the row, so the row gives
 * up the chip's extra width. That width follows from the words, never from
 * whether the chip is in the row: if it did, folding the chip into More would
 * make room for it again, and it would flicker.
 *
 * `:where()` keeps these rules weaker than a theme's, because Monokai stacks
 * the footer in a column on phones and draws the chip as a tile there. Both
 * still win over bb's own classes, which are in a cascade layer.
 */
const shown = (value: string) => {
  const words = `${`Reset ${value}`.length * CHARACTER_EM} * var(--text-2xs, 0.625rem)`;
  return `
:where([data-sidebar="footer"] > [data-sidebar="menu"] > [data-sidebar="menu-item"]) > [data-sidebar="menu"] {
  width: calc(100% - (${CHIP_REM - ICON_REM}rem + ${words}));
}
${CELL} {
  --usage-bar-reset-chip: inline-flex;
  --usage-bar-reset-glyph: none;
}
:where(${CELL}) > [data-sidebar="menu-button"] {
  position: relative;
  width: auto;
  max-width: calc(${CHIP_REM}rem + ${words});
  height: auto;
  overflow: visible;
  border-radius: 9999px;
}
:where(${CELL}) > [data-sidebar="menu-button"]::after {
  content: "";
  position: absolute;
  inset: min(0px, calc((100% - 1.75rem) / 2));
}
@media (max-width: 767px), (pointer: coarse) {
  :where(${CELL}) > [data-sidebar="menu-button"]::after {
    inset: min(0px, calc((100% - 2.75rem) / 2));
  }
}
:where(${CELL} > [data-sidebar="menu-button"]) > [data-icon-root] {
  width: auto;
  min-width: 0;
  height: auto;
  flex-shrink: 1;
  opacity: 1;
}
`;
};

/**
 * Registration is fixed at load, so with no countdown these rules take the item
 * out of the row and the More menu, with the menu's divider when nothing else
 * is above it. bb still counts the item as one of the icons that fit. The row
 * gets that place back, an icon and its gap, only while the item holds one:
 * beyond the row's end it takes none. `!important`, because a theme may lay out
 * the cell. A theme with other sizes on a phone names its own as
 * `--usage-bar-footer-step`.
 */
const ABSENT = `
${CELL},
${MENU} ${MENU_ITEM},
${MENU} ${MENU_ITEM}:first-child + [role="separator"],
${MENU} ${MENU_ITEM}:first-child + hr {
  display: none !important;
}
:where([data-sidebar="menu-item"]) > [data-sidebar="menu"]:has(> ${CELL}) {
  --usage-bar-reset-place: 36px;
  width: calc(100% + var(--usage-bar-reset-place));
}
@media (pointer: fine) {
  :where([data-sidebar="menu-item"]) > [data-sidebar="menu"]:has(> ${CELL}) {
    --usage-bar-reset-place: 30px;
  }
}
@media (max-width: 767px) and (pointer: coarse) {
  :where([data-sidebar="menu-item"]) > [data-sidebar="menu"]:has(> ${CELL}) {
    --usage-bar-reset-place: var(--usage-bar-footer-step, 40px);
  }
}
`;

/** Turned off, the item also leaves the editor behind "Customize footer". */
const OFF = `${ABSENT}
[data-footer-more-item="${KEY}"],
[data-testid="sidebar-footer-customize-inline"] li:has(> [data-footer-icon="${KEY}"]) {
  display: none !important;
}
`;

/** The footer's styles for what the chip now shows. */
export function footerCss(view: ResetView): string {
  if (view.status === "countdown") return shown(view.countdown.value);
  return view.status === "off" ? OFF : ABSENT;
}

/** Who takes the focus when the chip, its details or its menu entry goes away with it. */
function nextFocus(document: Document): HTMLElement | null | undefined {
  const focused = document.activeElement;
  return focused?.closest(`${CELL}, [data-usage-bar-details]`)
    ? document.getElementById("sidebar-footer-more")
    : focused?.closest(MENU_ITEM)?.closest<HTMLElement>(MENU);
}

/**
 * The footer's styles, and the More menu's entry while they hide it. Tab in
 * bb's phone drawer would still try a hidden entry and stop there, but it
 * passes over what is `inert`.
 *
 * The icon lends its element while it is mounted, so nothing searches the page
 * for the entry. All of it lasts only while the content script runs.
 */
export function createFooterText(store: ResetStore) {
  const entries = new Set<HTMLElement>();
  /** Those made inert here, not ones that were before. */
  const inert = new Set<HTMLElement>();
  /** The script runs and there is no countdown. */
  let isHiding = false;

  const free = (entry: HTMLElement) => {
    if (inert.delete(entry)) entry.inert = false;
  };
  const mark = (entry: HTMLElement) => {
    if (!isHiding) free(entry);
    else if (!entry.inert) {
      entry.inert = true;
      inert.add(entry);
    }
  };
  const setHiding = (next: boolean) => {
    isHiding = next;
    for (const entry of entries) mark(entry);
  };

  return {
    /** The icon's element, until the returned function runs. */
    lend(icon: Element): () => void {
      const entry = icon.closest<HTMLElement>(MENU_ITEM);
      if (!entry) return () => {};
      entries.add(entry);
      mark(entry);
      return () => {
        entries.delete(entry);
        free(entry);
      };
    },
    /** Run by the content script until `signal` aborts. */
    start(document: Document, signal: AbortSignal): void {
      if (signal.aborted) return;
      const style = document.createElement("style");
      style.setAttribute("data-usage-bar-footer", "");
      const update = () => {
        const view = store.getView();
        const css = footerCss(view);
        if (style.textContent === css) return;
        const isAbsent = view.status !== "countdown";
        const next = isAbsent ? nextFocus(document) : null;
        style.textContent = css;
        setHiding(isAbsent);
        // Once the item is hidden: a focused menu hands the focus to its current item if it can.
        next?.focus({ preventScroll: true });
      };
      update();
      const unsubscribe = store.subscribe(update);
      document.head.append(style);
      signal.addEventListener(
        "abort",
        () => {
          unsubscribe();
          style.remove();
          setHiding(false);
        },
        { once: true },
      );
    },
  };
}
/* workaround:usage-bar/footer-text end */
