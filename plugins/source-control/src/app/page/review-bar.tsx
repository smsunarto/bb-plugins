/**
 * The narrow review's bottom bar: "‹ 1 of 4 ›" steps through the
 * open review items, beside the page's send controls. It sits inside the review’s
 * scroll chain, with a solid background for code scrolling under it.
 */
import {
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from "react";
import type { ChangeKey } from "../../core/ids.ts";
import { Button } from "@bb-plugins/ui/button";
import { cx, plural } from "../format.ts";
import { useChangeReview } from "../review-data.ts";
import { Chevron } from "./icons.tsx";
import { Hint } from "../ui.tsx";
import { FocusContext, type PagerDirection, type Spot } from "./review-focus.ts";

/** The bar's height plus its gap from the bottom, set on the bar's host while the bar shows. */
const SPACE = "--sc-review-bar-space";

/** Keep the bar in the scroll chain and the content wrapper first for diff virtualization. */
export function ReviewScroller({
  bar,
  children,
  className,
  contentClassName,
  scroller,
  testId,
}: {
  bar?: ReactNode;
  children: ReactNode;
  className: string;
  contentClassName?: string;
  scroller?: RefObject<HTMLDivElement | null>;
  testId?: string;
}) {
  const hasBar = Boolean(bar);
  return (
    <div
      ref={scroller}
      data-testid={testId}
      data-sc-review-scroll=""
      className={cx(className, hasBar && "scroll-pb-[var(--sc-review-bar-space,4rem)]")}
    >
      <div
        className={cx(
          contentClassName,
          contentClassName && "pb-4",
          // Fill a short page up to the bar. For long diffs the bar takes its
          // own space in flow, so the very last line always scrolls clear.
          hasBar && "min-h-[calc(100%-var(--sc-review-bar-space,4rem))]",
        )}
      >
        {children}
      </div>
      {bar}
    </div>
  );
}

/** Autofocus reveals the text field alone. Keep the action row above the
 * bottom bar as well, even when the keyboard or a panel resize changes the
 * available height. ResizeObserver delivers after layout. Never chase a
 * reader's scroll or move the surrounding thread. */
export function useRevealComposer(ref: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const editor = ref.current;
    const column = editor?.closest<HTMLElement>("[data-sc-review-scroll]");
    if (!editor || !column || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!editor.contains(editor.ownerDocument.activeElement)) return;
      const box = column.getBoundingClientRect();
      const form = editor.getBoundingClientRect();
      if (!box.height || !form.height) return;
      const reserved = Number.parseFloat(column.style.getPropertyValue(SPACE)) || 0;
      const bottom = box.bottom - reserved - 8;
      // Allow for the sticky file header and leave the commented line in view.
      const top = box.top + 68;
      if (form.bottom > bottom) column.scrollTop += form.bottom - bottom;
      else if (form.top < top && form.height < bottom - top) column.scrollTop -= top - form.top;
    });
    // An annotation may be slotted into the diff before its textarea gets
    // focus. Start observing at focus time, including a later return by Tab.
    const start = () => {
      observer.observe(editor);
      observer.observe(column);
    };
    const stop = () => observer.disconnect();
    editor.addEventListener("focusin", start);
    editor.addEventListener("focusout", stop);
    if (editor.contains(editor.ownerDocument.activeElement)) start();
    return () => {
      editor.removeEventListener("focusin", start);
      editor.removeEventListener("focusout", stop);
      observer.disconnect();
    };
  }, [ref]);
}

/**
 * Sets `--sc-review-bar-space` on the bar's host to the height of `float`,
 * the bar with its gap from the bottom, for as long as the bar is mounted.
 * The border box is observed, so a change of the bottom inset (the gap) moves
 * the reserve with the bar.
 */
export function useReserveSpace(float: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const element = float.current;
    const host = element?.parentElement;
    // An engine without ResizeObserver reserves no room; the 4rem estimate remains.
    if (!element || !host || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      const height = entry?.borderBoxSize[0]?.blockSize;
      if (height !== undefined) host.style.setProperty(SPACE, `${Math.ceil(height)}px`);
    });
    observer.observe(element, { box: "border-box" });
    return () => {
      observer.disconnect();
      host.style.removeProperty(SPACE);
    };
  }, [float]);
}

function Step({
  direction,
  onClick,
  label,
  buttonRef,
  compact,
}: {
  direction: PagerDirection;
  compact: boolean;
  onClick: (direction: PagerDirection, button: HTMLButtonElement) => void;
  label: string;
  buttonRef: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <Hint label={label}>
      <Button
        ref={buttonRef}
        size={compact ? "icon-xs" : "icon-sm"}
        variant="ghost"
        aria-label={label}
        onClick={(event) => onClick(direction, event.currentTarget)}
        className="pointer-coarse:size-11"
      >
        <Chevron className={direction < 0 ? "rotate-90" : "-rotate-90"} />
      </Button>
    </Hint>
  );
}

/** Both layouts step over open items, without changing the selection for Send. */
export function ReviewPager({
  items,
  compact = false,
}: {
  items: readonly Spot[];
  compact?: boolean;
}) {
  const focus = useContext(FocusContext);
  const subscribe = useCallback(
    (listener: () => void) => focus?.subscribe(listener) ?? (() => {}),
    [focus],
  );
  const focused = useSyncExternalStore(subscribe, () => focus?.getFocused() ?? null);
  const at = items.findIndex((item) => item.id === focused);
  const go = (step: PagerDirection, button: HTMLButtonElement) => {
    if (items.length === 0) return;
    const next =
      at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length;
    focus?.reveal(
      items[next]!,
      !compact && button.ownerDocument.activeElement === button ? step : null,
    );
  };

  const previousButton = useRef<HTMLButtonElement>(null);
  const nextButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (compact) return;
    const direction = focus?.takePagerFocus();
    if (!direction) return;
    const button = (direction < 0 ? previousButton : nextButton).current;
    // Restore the pager's focus if removing the old bar dropped it to the page.
    if (button && button.ownerDocument.activeElement === button.ownerDocument.body) {
      button.focus({ preventScroll: true });
    }
  }, [focus, compact]);

  return (
    <div className="flex shrink-0 items-center">
      <Step
        compact={compact}
        direction={-1}
        label="Previous item"
        onClick={go}
        buttonRef={previousButton}
      />
      <span
        aria-live="polite"
        className={
          compact
            ? "sr-only"
            : "px-1 text-[13px] leading-5 whitespace-pre text-foreground tabular-nums"
        }
        data-testid={compact ? "sc-rail-position" : "sc-review-bar-position"}
      >
        {at < 0 ? plural(items.length, "item") : `${at + 1} of ${items.length}`}
      </span>
      <Step compact={compact} direction={1} label="Next item" onClick={go} buttonRef={nextButton} />
    </div>
  );
}

/**
 * Steps through the open review items in reading order, revealing each in the
 * diff, beside `children`, the send controls.
 *
 * Render it after the content in ReviewScroller so it stays at the bottom.
 */
export function ReviewBar({
  changeKey,
  order,
  children,
}: {
  changeKey: ChangeKey;
  /** Each path's place in the reading order. */
  order: ReadonlyMap<string, number>;
  /** The send controls. */
  children: ReactNode;
}) {
  const { stable } = useChangeReview(changeKey);
  const items = useMemo(
    () =>
      stable.items
        .filter((item) => item.state === "open" && !stable.fixing.has(item.id))
        .toSorted(
          (a, b) =>
            (order.get(a.anchor.path) ?? Infinity) - (order.get(b.anchor.path) ?? Infinity) ||
            (a.anchor.line ?? 0) - (b.anchor.line ?? 0),
        ),
    [stable.items, stable.fixing, order],
  );
  const float = useRef<HTMLDivElement>(null);
  useReserveSpace(float);

  return (
    <div
      ref={float}
      // bb may supply either the page or side-panel inset. Keep touch targets
      // above the home indicator even when the viewport changes mid-review.
      className="@container/bar sticky bottom-0 left-0 z-10 flex justify-center border-t border-border-hairline bg-background px-2 pt-2 pb-[calc(max(0.5rem,calc(1.25rem-var(--bb-content-bottom-inset,0px)))+var(--plugin-page-bottom-inset,0px)+var(--bb-panel-bottom-inset,0px))]"
    >
      <div
        data-testid="sc-review-bar"
        className={cx(
          "flex w-full max-w-lg flex-wrap items-center gap-1 px-1",
          items.length ? "justify-between" : "justify-end",
        )}
      >
        {items.length ? <ReviewPager items={items} /> : null}
        {children}
      </div>
    </div>
  );
}
