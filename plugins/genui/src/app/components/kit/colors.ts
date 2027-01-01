// Colors for what classes can't reach: SVG paint, canvases, gradients and
// amounts computed from data. Each is made from the theme's tokens; a class
// uses Tailwind's own `bg-success/12` instead.

/** BB's timeline accent: a muted blue in the stock themes. */
export const ACCENT = "var(--timeline-accent)";

/** `percent` of a color over whatever is behind it. */
export const tint = (color: string, percent: number) =>
  `color-mix(in oklab, ${color} ${percent}%, transparent)`;

/** `percent` of a color in another: the page's own ground, so marks that overlap stay opaque. */
export const mix = (color: string, percent: number, ground = "var(--background)") =>
  `color-mix(in oklab, ${color} ${percent}%, ${ground})`;
