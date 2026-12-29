import type { ResetView } from "./reset-store.ts";

/** The usual words. The loading chip takes their width, so nothing moves when they arrive. */
export const USUAL_TEXT = { long: "Reset 21h", short: "21h" };

/** The chip's words, and a short form for a theme that has room for a tile only. */
export function chipText(view: ResetView): { long: string; short: string } | null {
  if (view.status === "unread") return { long: "Couldn’t read", short: "Unread" };
  if (view.status !== "ready") return null;
  const { kind, value } = view.chip;
  // "59m ago" is wider than a 44px tile, so a tile says "<1h" for the first hour.
  const short = kind === "confirmed" ? value.replace(/^\d+m ago$/, "<1h") : value;
  return { long: `Reset ${value}`, short };
}

/** Whether the chip needs its glyph beside the words, to say that the reading is old or missing. */
export const isMarked = (view: ResetView): boolean =>
  view.status === "unread" || (view.status === "ready" && view.isOld);
