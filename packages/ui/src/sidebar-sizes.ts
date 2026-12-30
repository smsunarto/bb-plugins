import type { CSSProperties } from "react";

/**
 * A sidebar list's sizes in px. One definition for the parts' CSS and for a
 * list that estimates row heights before they mount.
 */
export interface SidebarSizes {
  /** A row, and the part of a section header that takes the click. */
  row: number;
  /** Between two rows. */
  gap: number;
  /** One level's indent. */
  step: number;
  /** The first level's icon center. Its title starts at twice this. */
  column: number;
  /** Above a section header's label. */
  headerPad: number;
}

/**
 * `compact` is bb's phone layout. A coarse pointer keeps 44px targets at every
 * width, so a wide touch screen gets taller rows in the desktop's columns.
 * `dense` is a tree of files: more rows in view, and more room for long names.
 */
export function sidebarSizes(compact: boolean, coarse: boolean, dense = false): SidebarSizes {
  return {
    row: compact || coarse ? 44 : dense ? 28 : 32,
    gap: dense ? 0 : 4,
    step: dense ? 12 : 16,
    column: compact ? 20 : 16,
    headerPad: compact ? 4 : 8,
  };
}

/** The sizes as the variables sidebar-list.css reads. */
export function sidebarSizeVars(sizes: SidebarSizes): CSSProperties {
  return {
    "--sb-row": `${sizes.row}px`,
    "--sb-gap": `${sizes.gap}px`,
    "--sb-step": `${sizes.step}px`,
    "--sb-column": `${sizes.column}px`,
    "--sb-header-pad": `${sizes.headerPad}px`,
  } as CSSProperties;
}
