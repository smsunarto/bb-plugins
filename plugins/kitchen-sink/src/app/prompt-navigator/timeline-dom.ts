import type { OutlineItem } from "./sdk.ts";
import { LANDING_OFFSET_PX, type MountedPrompt, type Placement } from "./targets.ts";

/*
 * Read-only use of bb's timeline DOM, which no SDK API exposes: the rail's
 * `[data-scroll-overlay]` host shares a parent with the conversation's scroll
 * viewport `[data-page-scroll-viewport]`, whose rows carry
 * `data-timeline-row-id` (a message's id for message rows).
 */
const OVERLAY = "[data-scroll-overlay]";
const SCROLLER = "[data-page-scroll-viewport]";
const ROW = "[data-timeline-row-id]";

/** The conversation's scroll viewport beside the rail, or null. */
export function scrollerBeside(rail: Element): HTMLElement | null {
  return rail.closest(OVERLAY)?.parentElement?.querySelector<HTMLElement>(SCROLLER) ?? null;
}

export interface MountedRow extends MountedPrompt {
  element: HTMLElement;
}

export interface Measurement {
  scroller: HTMLElement;
  /** Null when nothing mounted places the top (for example, only tool rows are mounted). */
  placement: Placement | null;
  /** The mounted user-message rows by id, for scrolling to one. */
  rows: ReadonlyMap<string, MountedRow>;
  /** No user-message row is mounted; the replies' sequences would place the top. */
  needsReplies: boolean;
}

/**
 * Measure the mounted user-message rows against the top of the scroll
 * viewport, at call time. With none mounted, place the top by a mounted
 * reply's sequence when `replies` is given.
 */
export function measureTimeline(
  scroller: HTMLElement,
  users: readonly OutlineItem[],
  replies: readonly OutlineItem[] | null,
): Measurement {
  const viewTop = scroller.getBoundingClientRect().top;
  const userIds = new Set(users.map((item) => item.id));
  const rows = new Map<string, MountedRow>();
  const mounted: MountedPrompt[] = [];
  const elements = scroller.querySelectorAll<HTMLElement>(ROW);
  for (const element of elements) {
    const id = element.dataset.timelineRowId;
    if (id === undefined || !userIds.has(id) || rows.has(id)) continue;
    const top = element.getBoundingClientRect().top - viewTop;
    rows.set(id, { id, top, element });
    mounted.push({ id, top });
  }
  if (mounted.length > 0) {
    return { scroller, placement: { kind: "rows", mounted }, rows, needsReplies: false };
  }
  if (replies === null) return { scroller, placement: null, rows, needsReplies: true };
  const seqById = new Map(replies.map((item) => [item.id, item.messageSeq]));
  for (const element of elements) {
    const seq = seqById.get(element.dataset.timelineRowId ?? "");
    if (seq !== undefined) {
      return { scroller, placement: { kind: "sequence", seq }, rows, needsReplies: true };
    }
  }
  return { scroller, placement: null, rows, needsReplies: true };
}

/**
 * Scroll so the mounted row starts just below the top, as bb's reveal places
 * it, with no highlight. Returns where the row should now start below the top;
 * a row near the end stops lower when the scroll reaches its limit.
 */
export function scrollRowToTop(scroller: HTMLElement, row: MountedRow): number {
  const before = scroller.scrollTop;
  scroller.scrollTop = before + row.top - LANDING_OFFSET_PX;
  return row.top - (scroller.scrollTop - before);
}

/**
 * Whether bb put the scroll back. While its timeline follows the latest
 * message, bb undoes a scroll that no wheel, key, or pointer input explains,
 * in its scroll handler before the next frame paints. The row's position is
 * compared rather than scrollTop, which bb also moves to hold rows in place
 * as others mount above them.
 */
export function scrollWasUndone(
  scroller: HTMLElement,
  row: MountedRow,
  expectedTop: number,
): boolean {
  if (!row.element.isConnected) return false;
  const top = row.element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  return Math.abs(top - expectedTop) > 8;
}
