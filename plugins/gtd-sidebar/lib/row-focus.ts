/**
 * Keeps keyboard focus in the list when a row leaves its shelf.
 *
 * Snooze, Wake now and a toast's Undo move a row to another shelf, which
 * unmounts the element that held focus and drops it to `<body>`. A keyboard
 * or screen-reader user triaging a shelf would then Tab back from the top of
 * the page after every move. These helpers put focus on the row's neighbour
 * in the same shelf instead, as Settle's advance does for the open thread.
 *
 * DOM-only, run from event handlers: no geometry reads, a few attribute
 * queries per frame for at most `HANDOFF_WINDOW_MS`.
 */

const ROW_LINK = "a[data-sidebar-thread-id]";
/** How long a handoff waits for the row to leave, or the Undo for it to return. */
export const HANDOFF_WINDOW_MS = 3_000;

/** A focus target that survives a re-render: a row by thread id, or an element. */
type FocusTarget = { threadId: string } | { element: HTMLElement };

/** The element under `selector` whose `attribute` is `value`, matched without building a selector from an id. */
function byAttribute(
  document: Document,
  selector: string,
  attribute: string,
  value: string,
): HTMLElement | null {
  const elements = Array.from(document.querySelectorAll<HTMLElement>(selector));
  return elements.find((element) => element.getAttribute(attribute) === value) ?? null;
}

function rowLink(document: Document, threadId: string): HTMLElement | null {
  const link = byAttribute(document, ROW_LINK, "data-sidebar-thread-id", threadId);
  return link === null || link.closest("[inert]") !== null ? null : link;
}

function resolve(document: Document, target: FocusTarget): HTMLElement | null {
  if ("element" in target) return target.element.isConnected ? target.element : null;
  return rowLink(document, target.threadId);
}

/**
 * Where focus goes once `row` leaves: the next row in its shelf, else the
 * previous one, else the shelf's fold button. The row's own family leaves
 * with it (a family snoozes and wakes together), so its children are skipped.
 */
export function neighbourFocusTarget(row: Element): FocusTarget | null {
  const shelf = row.closest("section");
  if (shelf === null) return null;
  const family = row.nextElementSibling;
  const leaving = (link: Element) =>
    row.contains(link) ||
    (family !== null && !family.hasAttribute("data-gtd-row") && family.contains(link));
  const links = Array.from(shelf.querySelectorAll<HTMLElement>(ROW_LINK)).filter(
    (link) => link.closest("[inert]") === null,
  );
  const own = links.findIndex((link) => row.contains(link));
  const after = links.slice(own + 1).find((link) => !leaving(link));
  const before = links
    .slice(0, Math.max(own, 0))
    .reverse()
    .find((link) => !leaving(link));
  const link = after ?? before;
  const threadId = link?.dataset.sidebarThreadId;
  if (threadId !== undefined) return { threadId };
  const header = shelf.querySelector<HTMLElement>(":scope > h2 > button");
  return header === null ? null : { element: header };
}

/**
 * The window's frame scheduler, or null where there is none (a DOM without
 * rendering, as in tests): focus is then left where the browser puts it.
 */
function frameScheduler(document: Document): ((step: () => void) => void) | null {
  const view = document.defaultView;
  if (view === null || typeof view.requestAnimationFrame !== "function") return null;
  return (step) => view.requestAnimationFrame(step);
}

/** Whether focus has nowhere useful to be: the page, or a node already gone. */
function focusLost(document: Document): boolean {
  const active = document.activeElement;
  return active === null || active === document.body || !active.isConnected;
}

/**
 * Call just before a command moves `threadId`'s row off its shelf. When focus
 * sits in that row, or in a menu opened from it, focus follows to the row's
 * neighbour once the row has gone. Focus anywhere else is left alone, so a
 * pointer click on a hover button never steals focus from the composer.
 *
 * A row that isn't `leaving` its place keeps the focus itself.
 */
export function handOffRowFocus(document: Document, threadId: string, leaving = true): void {
  const row = byAttribute(document, "[data-gtd-row]", "data-gtd-row", threadId);
  const active = document.activeElement;
  if (row === null || active === null) return;
  const fromRow = row.contains(active);
  const fromMenu = active.closest('[role="menu"]') !== null;
  if (!fromRow && !fromMenu) return;
  const target = leaving ? neighbourFocusTarget(row) : { threadId };
  if (target === null) return;
  const nextFrame = frameScheduler(document);
  if (nextFrame === null) return;
  const deadline = performance.now() + HANDOFF_WINDOW_MS;
  const step = () => {
    if (focusLost(document)) {
      // The neighbour can leave too, as the fold button of a shelf the move
      // emptied; the moved row, where it lands open, is the next best place.
      (resolve(document, target) ?? rowLink(document, threadId))?.focus();
      return;
    }
    // A menu still closing, or focus still on a row about to leave: wait.
    // Focus that went anywhere else was put there on purpose.
    const current = document.activeElement!;
    const waiting = current.closest('[role="menu"]') !== null || (leaving && row.contains(current));
    if (waiting && performance.now() < deadline) nextFrame(step);
  };
  nextFrame(step);
}

/**
 * After a toast's Undo, focus the row once it is back on its shelf, unless
 * the user has moved focus somewhere real in the meantime. Sonner removes
 * the toast that held focus, so without this it falls to `<body>`.
 */
export function focusRowWhenBack(document: Document, threadId: string): void {
  const nextFrame = frameScheduler(document);
  if (nextFrame === null) return;
  const deadline = performance.now() + HANDOFF_WINDOW_MS;
  const step = () => {
    const current = document.activeElement;
    const inToast = current !== null && current.closest("[data-sonner-toaster]") !== null;
    if (!focusLost(document) && !inToast) return;
    const link = rowLink(document, threadId);
    if (link !== null) {
      link.focus();
      return;
    }
    if (performance.now() < deadline) nextFrame(step);
  };
  nextFrame(step);
}
