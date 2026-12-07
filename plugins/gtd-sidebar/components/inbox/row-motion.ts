/**
 * Dense list rows do not transition their highlight, so it tracks the pointer
 * and the arrow keys exactly with no lag during fast navigation. This mirrors
 * `LIST_HOVER_TRANSITION` in the other plugins' `components/ui/motion.ts`; the
 * inbox is the densest, most keyboard-driven list in the product and had been
 * running a 150ms fade instead.
 */
export const LIST_HOVER_TRANSITION = "transition-none";

/**
 * The sidebar's hover fill, shared by thread rows, parked rows, nav rows and
 * the row a menu is open for. The theme picks it through
 * `--monokai-sidebar-row-hover`, so a light palette can lighten on hover
 * (bb's own `--sidebar-accent` darkens there); other themes keep bb's step.
 * app.css's project and shelf headers use the same variable.
 */
export const ROW_HOVER_FILL = "bg-[var(--monokai-sidebar-row-hover,var(--sidebar-accent))]";
export const ROW_HOVER = "hover:bg-[var(--monokai-sidebar-row-hover,var(--sidebar-accent))]";
