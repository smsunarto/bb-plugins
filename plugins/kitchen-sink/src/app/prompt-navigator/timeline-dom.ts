import type { OutlineItem } from "./sdk.ts";
import { topSequence, windowAtTop, type RowBox, type SpacerBox } from "./targets.ts";

/*
 * Read-only use of bb's timeline DOM, which no SDK API exposes: the rail's
 * `[data-scroll-overlay]` host shares a parent with the conversation's scroll
 * viewport `[data-page-scroll-viewport]`. Its rows carry `data-timeline-row-id`
 * (a message's id for message rows), and `[data-timeline-window-spacer]`
 * stands in for rows bb has not mounted.
 */
const OVERLAY = "[data-scroll-overlay]";
const SCROLLER = "[data-page-scroll-viewport]";
const ROW = "[data-timeline-row-id]";
const SPACER = "[data-timeline-window-spacer]";

/** The conversation's scroll viewport beside the rail, or null. */
export function scrollerBeside(rail: Element): HTMLElement | null {
  return rail.closest(OVERLAY)?.parentElement?.querySelector<HTMLElement>(SCROLLER) ?? null;
}

export interface TimelineBoxes {
  rows: RowBox[];
  spacers: SpacerBox[];
}

/** The mounted rows and window spacers, measured against the top of the scroll viewport now. */
export function readTimeline(scroller: HTMLElement): TimelineBoxes {
  const viewTop = scroller.getBoundingClientRect().top;
  const rows: RowBox[] = [];
  for (const element of scroller.querySelectorAll<HTMLElement>(ROW)) {
    const id = element.dataset.timelineRowId;
    if (id === undefined) continue;
    const rect = element.getBoundingClientRect();
    rows.push({ id, top: rect.top - viewTop, bottom: rect.bottom - viewTop });
  }
  const spacers: SpacerBox[] = [];
  for (const element of scroller.querySelectorAll<HTMLElement>(SPACER)) {
    const rect = element.getBoundingClientRect();
    spacers.push({ top: rect.top - viewTop, bottom: rect.bottom - viewTop });
  }
  return { rows, spacers };
}

/** How long after a press a scroll counts as bb's reveal moving the view, not the person. */
export const REVEAL_FOLLOW_MS = 600;

/**
 * The prompt the navigator last asked bb to reveal, the scroll position since,
 * and when it asked. Scrolling within REVEAL_FOLLOW_MS of the press moves
 * `scrollTop` along (bb's reveal); any later scroll ends it.
 */
export interface PendingReveal {
  seq: number;
  scrollTop: number;
  at: number;
}

/** Let bb's reveal move the view without ending the pending reveal. */
export function followReveal(
  pending: PendingReveal | null,
  scroller: HTMLElement,
  now: number,
): void {
  if (pending !== null && now - pending.at < REVEAL_FOLLOW_MS)
    pending.scrollTop = scroller.scrollTop;
}

export interface Located {
  /** The top of the view as a message sequence, or null when nothing in the window places it. */
  top: number | null;
  /** The window holds no user prompt, so replies' sequences are needed to place the top. */
  needsReplies: boolean;
}

/**
 * Where the top of the view is now. Until the person scrolls after a reveal
 * was asked for, the revealed prompt is the top: bb reveals a frame or more
 * later, and stops short when the scroll reaches its limit, so a quick second
 * click and a click at the limit both step on from it.
 */
export function locateTop(
  scroller: HTMLElement,
  users: readonly OutlineItem[],
  replies: readonly OutlineItem[] | null,
  pending: PendingReveal | null,
): Located {
  if (pending !== null && scroller.scrollTop === pending.scrollTop) {
    return { top: pending.seq, needsReplies: false };
  }
  const { rows, spacers } = readTimeline(scroller);
  const window = windowAtTop(rows, spacers);
  const userSeq = new Map(users.map((item) => [item.id, item.messageSeq]));
  const replySeq = new Map((replies ?? []).map((item) => [item.id, item.messageSeq]));
  const top = topSequence(
    window,
    (id) => userSeq.get(id) ?? replySeq.get(id),
    (id) => userSeq.has(id),
  );
  return { top, needsReplies: !window.some((row) => userSeq.has(row.id)) };
}
