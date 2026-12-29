import type { ResetView } from "./reset-store.ts";

/** The loading chip is as wide as its usual words, "Reset 21h". */
export const LOADING_CHARACTERS = 9;

/** The chip's words, and a short form for a theme that has room for a tile only. */
export function chipText(view: ResetView): { long: string; short: string } | null {
  if (view.status === "unread") return { long: "Couldn’t read", short: "Unread" };
  if (view.status !== "ready") return null;
  return { long: `Reset ${view.chip.value}`, short: view.chip.value };
}

/** Whether the chip needs its glyph beside the words, to say that the reading is old or missing. */
export const isMarked = (view: ResetView): boolean =>
  view.status === "unread" || (view.status === "ready" && view.isOld);
