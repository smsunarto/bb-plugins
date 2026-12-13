import {
  targetsFromWindow,
  windowAtTop,
  type OutlineItem,
  type PromptTargets,
  type RowBox,
  type SpacerBox,
} from "./targets.ts";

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
    rows.push({ id, top: rect.top - viewTop, bottom: rect.bottom - viewTop, index: rows.length });
  }
  const spacers: SpacerBox[] = [];
  for (const element of scroller.querySelectorAll<HTMLElement>(SPACER)) {
    const rect = element.getBoundingClientRect();
    spacers.push({ top: rect.top - viewTop, bottom: rect.bottom - viewTop });
  }
  return { rows, spacers };
}

/** Within this distance of the bottom, the view cannot scroll further down. */
const AT_LIMIT_PX = 1;

export interface Located {
  /** Null while the top cannot be placed yet (the window's replies are still loading). */
  targets: PromptTargets | null;
  /** The window holds no user prompt, so replies' sequences are needed to place the top. */
  needsReplies: boolean;
}

export function indexOutline(items: readonly OutlineItem[]) {
  const sequences = new Map<string, number>();
  for (const item of items) sequences.set(item.id, item.messageSeq);
  return { items, sequences };
}

type Outline = ReturnType<typeof indexOutline>;

/** The replies bb has loaded, and whether that is every reply in the thread. */
export type Replies = Outline & { complete: boolean };

export const NO_REPLIES: Replies = { ...indexOutline([]), complete: false };

/**
 * The person's own prompts either side of the top of the view now, from fresh
 * geometry. A loaded reply places the top whatever the whole-thread read's
 * status; bounding a window of tool rows waits for every reply. At the scroll
 * limit nothing below the top can move up, so Next has no target.
 */
export function locateTargets(scroller: HTMLElement, users: Outline, replies: Replies): Located {
  const { rows, spacers } = readTimeline(scroller);
  const window = windowAtTop(rows, spacers);
  const placed = targetsFromWindow(
    users.items,
    rows,
    window,
    (id) => users.sequences.get(id) ?? replies.sequences.get(id),
    (id) => users.sequences.has(id),
    replies.complete,
  );
  const atLimit = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= AT_LIMIT_PX;
  const targets = placed !== null && atLimit ? { ...placed, next: null } : placed;
  return { targets, needsReplies: !window.some((row) => users.sequences.has(row.id)) };
}
