/** The suggestion menu's box, for its rows and for what stands in while they load. */
export const MENU_FRAME_CLASS =
  "@container/mention-menu flex max-h-(--promptbox-typeahead-max-height) flex-col overflow-hidden rounded-md border border-border bg-popover text-popover-foreground";

/**
 * One size from the first state shown to the last: the menu opens above the composer, so
 * any change in its height moved its top edge and every row. The list's own maximum,
 * 192px of rows on desktop and 320px of 44px touch rows, is the size; a short composer
 * still caps it through the outer max height, and fewer rows leave space below them.
 */
export const MENU_LIST_CLASS = "h-48 min-h-0 overflow-y-auto pointer-coarse:h-80";
