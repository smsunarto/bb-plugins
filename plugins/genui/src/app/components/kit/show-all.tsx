import { Button } from "@bb-plugins/ui/button";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import { useLayoutEffect, useRef } from "react";
import { formatNumber } from "../../block/values";
/* workaround:genui/show-all-at-end begin */
import { flushSync } from "react-dom";
import { SNAP_HEIGHT } from "./motion";
/* workaround:genui/show-all-at-end end */

/** The nearest ancestor that scrolls `element` up and down; while all of it fits, the outermost that would. */
function scrollerOf(element: Element): Element | null {
  let fits: Element | null = null;
  for (let box = element.parentElement; box !== null; box = box.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(box).overflowY)) continue;
    if (box.scrollHeight > box.clientHeight) return box;
    fits = box;
  }
  // jsdom has no scrollingElement.
  return fits ?? document.scrollingElement ?? null;
}

/* workaround:genui/show-all-at-end begin */
/** How near its end bb still counts a thread as at it. */
const BB_END_PX = 4;

/**
 * bb keeps a thread it holds at its end there while content grows, so a list
 * opened from the end pushes its own rows off the top. bb lets go when the
 * reader scrolls up, and a wheel event is how it tells a reader's scroll from
 * its own. So this lets bb follow, then scrolls back before the frame paints:
 * its observer is newer than bb's, so it runs after it. False when `scroller`
 * isn't at its end.
 */
function growFromEnd(control: Element, scroller: Element, grow: () => void): boolean {
  const start = scroller.scrollTop;
  if (scroller.scrollHeight - scroller.clientHeight - start > BB_END_PX) return false;
  // A glide would start at the old height, which is the end again.
  control.dispatchEvent(new Event(SNAP_HEIGHT, { bubbles: true }));
  flushSync(grow);
  const observer = new ResizeObserver(() => {
    observer.disconnect();
    scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 }));
    scroller.scrollTop = start;
  });
  observer.observe(scroller);
  return true;
}

/* workaround:genui/show-all-at-end end */

const SHOW_ALL_BOX =
  "h-auto w-full rounded-none border-0 py-2 max-md:min-h-11 pointer-coarse:min-h-11";

/** Where ShowAll goes while the list loads, as tall as the control: the same button around an empty line. */
export function ShowAllPlaceholder() {
  return (
    <div aria-hidden className="border-t border-border">
      <Button asChild variant="plain" size="sm" className={cn(SHOW_ALL_BOX, "pointer-events-none")}>
        <span>
          &nbsp;
          <Skeleton className="h-2 w-20 rounded-sm" />
        </span>
      </Button>
    </div>
  );
}

/**
 * "Show all 40 files" under a collapsed list. With `open` it stays under the
 * expanded list as "Show fewer". The rows it hides sit above it, so closing a
 * long list could carry the control off the top of the view; it then scrolls
 * back to where it was pressed.
 */
export function ShowAll({
  count,
  noun,
  open,
  onClick,
}: {
  count: number;
  noun: string;
  open?: boolean;
  onClick: () => void;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const pressedAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    const before = pressedAt.current;
    pressedAt.current = null;
    if (open !== false || before === null || button.current === null) return;
    const scroller = scrollerOf(button.current);
    if (scroller === null) return;
    const top = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const after = button.current.getBoundingClientRect().top;
    if (after < top) scroller.scrollTop += after - before;
  }, [open]);
  return (
    <div className="border-t border-border">
      <Button
        ref={button}
        aria-expanded={open}
        type="button"
        // Not ghost, which stays filled while expanded and would read as a stuck selection.
        variant="plain"
        size="sm"
        onClick={() => {
          const control = button.current;
          if (control === null) return;
          pressedAt.current = control.getBoundingClientRect().top;
          /* workaround:genui/show-all-at-end begin */
          const scroller = open ? null : scrollerOf(control);
          if (scroller !== null && growFromEnd(control, scroller, onClick)) return;
          /* workaround:genui/show-all-at-end end */
          onClick();
        }}
        className={cn(SHOW_ALL_BOX, "gap-1 font-normal text-muted-foreground hover:bg-state-hover")}
      >
        {open ? "Show fewer" : `Show all ${formatNumber(count)} ${noun}`}
        <Icon name="ChevronDown" aria-hidden className={cn(open && "rotate-180")} />
      </Button>
    </div>
  );
}
