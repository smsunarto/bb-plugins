/**
 * Stops a desktop menu, submenu or popover at the window's edge and scrolls the rest, with no
 * native bar over its rows. Put it before the caller's `className`, whose own height and overflow
 * then win; `overflow-visible` opts out content that draws outside its box.
 *
 * Radix's popper publishes the space left on the side the overlay opened. Each part's own
 * `--radix-*-content-available-height` is an alias of it.
 */
export const OVERLAY_SCROLL_CLASS =
  "max-h-(--radix-popper-available-height) scroll-py-1 overflow-x-hidden overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

/**
 * Keeps a desktop overlay 8px off the window's top and bottom, so its corners and shadow show. The
 * sides keep Radix's own default. Put it before the caller's props, whose own padding then wins.
 */
export const OVERLAY_COLLISION_PADDING = { top: 8, bottom: 8 };
