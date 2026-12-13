import { useEffect, useLayoutEffect, useMemo, useState, type RefObject } from "react";
import {
  DISCLOSURE_START_EVENT,
  disclosureTiming,
  type DisclosureTiming,
} from "../lib/disclosure-motion";
import { defaultRangeExtractor, useVirtualizer } from "@tanstack/react-virtual";
import {
  estimateInboxItemSize,
  pinnedRowIndexes,
  type InboxItemSizeContext,
  type InboxWindowItem,
  type InboxWindowLayout,
} from "../lib/inbox-window";

/**
 * Rows mounted past each edge of the viewport. About 400px of cards, so a
 * fling reaches mounted rows before the next render lands.
 */
const OVERSCAN = 12;

/** A header's place in the list window, so the window measures it. */
export interface HeaderMeasureProps {
  measureRef: (element: Element | null) => void;
  measureIndex: number | undefined;
}

export interface InboxWindow {
  /** Flat indexes of the rows that mount this render. */
  mounted: ReadonlySet<number>;
  /** Ref for every mounted header and row wrapper; each carries `data-index`. */
  measureRef: (element: Element | null) => void;
  /** The height the items `from` to `to` (exclusive) take in the list. */
  span: (from: number, to: number) => number;
}

/**
 * Windows the thread list's rows over its scroll container.
 *
 * The list keeps its nested shape (shelves, project groups, rows), so sticky
 * shelf headers, whole-group sorting and the scroll clip all work as they do
 * with every row mounted. Only rows window: a run of unmounted rows becomes
 * one placeholder as tall as the rows it stands for. The virtualizer does the
 * bookkeeping over the flat item list, headers included, so every placeholder
 * is sized from the same measurements the range is computed from.
 */
export function useInboxWindow({
  layout,
  scrollRef,
  isCompactViewport,
  isCoarsePointer,
  activeThreadId,
  focusedThreadId,
  draggedThreadId,
}: InboxItemSizeContext & {
  layout: InboxWindowLayout;
  scrollRef: RefObject<HTMLElement | null>;
  /** Threads whose rows stay mounted wherever the list scrolls. */
  activeThreadId: string | null;
  focusedThreadId: string | null;
  draggedThreadId: string | null;
}): InboxWindow {
  const { items } = layout;
  const pinned = useMemo(
    () => pinnedRowIndexes(items, [activeThreadId, focusedThreadId, draggedThreadId]),
    [items, activeThreadId, focusedThreadId, draggedThreadId],
  );
  // TanStack Virtual invalidates measurements on getItemKey identity, but
  // not estimateSize. Keep the pair stable until layout or sizing changes.
  const sizing = useMemo(() => {
    const context = { isCompactViewport, isCoarsePointer };
    return {
      getItemKey: (index: number) => items[index]!.key,
      estimateSize: (index: number) => estimateInboxItemSize(items[index]!, context),
    };
  }, [items, isCompactViewport, isCoarsePointer]);
  // oxlint-disable-next-line react/incompatible-library -- plugin bundles get no React Compiler; the virtualizer re-renders by itself
  const virtualizer = useVirtualizer<HTMLElement, Element>({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    ...sizing,
    overscan: OVERSCAN,
    rangeExtractor: (range) =>
      [...new Set([...defaultRangeExtractor(range), ...pinned])].sort((a, b) => a - b),
    measureElement: measureWithMargins,
    // A scroll re-renders the whole list; let React batch it. The overscan
    // covers the frame it waits.
    useFlushSync: false,
  });
  // Rows sit in normal flow, so a row resizing above the fold already moves
  // everything below it. The browser's scroll anchoring holds the viewport
  // still, as it does with every row mounted; the virtualizer adding its own
  // correction on top would jump the list by the same amount again.
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;
  const mounted = new Set<number>();
  for (const item of virtualizer.getVirtualItems()) {
    if (items[item.index]?.kind === "row") mounted.add(item.index);
  }
  const retained = useDisclosureViewport(items, mounted, scrollRef);
  for (const index of retained) mounted.add(index);
  const measurements = virtualizer.measurementsCache;
  return {
    mounted,
    measureRef: virtualizer.measureElement,
    span: (from, to) => measurements[to - 1]!.end - measurements[from]!.start,
  };
}

/**
 * An item's share of the list: its box plus its margins. Rows and project
 * headers space themselves with a top margin, so measuring the box alone
 * would leave every placeholder short by the gaps it replaces.
 */
function measureWithMargins(element: Element): number {
  const style = getComputedStyle(element);
  return (
    element.getBoundingClientRect().height +
    (Number.parseFloat(style.marginTop) || 0) +
    (Number.parseFloat(style.marginBottom) || 0)
  );
}

// Scroll and focus changes only need to record the viewport for a future
// disclosure. Like useStableThreads, publish only committed renders.
function createViewportHistory() {
  let keys: readonly string[] = [];
  return {
    commit(next: readonly string[]) {
      keys = next;
    },
    retain: (retained: ReadonlySet<string>) => new Set([...retained, ...keys]),
  };
}

/** Keep the preceding viewport visible while an opening panel catches up with
 * its final virtual height. Keys missing from the new layout (closed rows) never
 * remain mounted. Only actual animation starts renew the deadline, including rapid reversals;
 * unrelated roster updates do not keep extending it.
 */
function useDisclosureViewport(
  items: readonly InboxWindowItem[],
  mounted: ReadonlySet<number>,
  scrollRef: RefObject<HTMLElement | null>,
) {
  const viewportKeys = [...mounted].map((index) => items[index]!.key);
  const [viewport] = useState(createViewportHistory);
  useLayoutEffect(() => viewport.commit(viewportKeys), [viewport, viewportKeys]);
  const [previous, setPrevious] = useState(() => ({
    order: items.map((item) => item.key),
    retainedKeys: new Set<string>(),
    epoch: 0,
    // How long to hold the old viewport: the last fold's timing.
    duration: disclosureTiming(null).duration,
  }));
  // Title and activity updates rebuild the items too. Only a change in
  // header or row order can displace the viewport during a disclosure.
  const orderChanged = useMemo(
    () =>
      items.length !== previous.order.length ||
      items.some((item, index) => item.key !== previous.order[index]),
    [items, previous.order],
  );
  if (orderChanged) {
    setPrevious({
      order: items.map((item) => item.key),
      retainedKeys: viewport.retain(previous.retainedKeys),
      epoch: previous.retainedKeys.size === 0 ? previous.epoch + 1 : previous.epoch,
      duration: previous.duration,
    });
  }
  useEffect(() => {
    const onStart = (event: Event) => {
      if (event.target instanceof Node && scrollRef.current?.contains(event.target)) {
        // The panel's own timing, which the theme may set.
        const { duration } = (event as CustomEvent<DisclosureTiming>).detail;
        setPrevious((current) => ({ ...current, epoch: current.epoch + 1, duration }));
      }
    };
    document.addEventListener(DISCLOSURE_START_EVENT, onStart);
    return () => document.removeEventListener(DISCLOSURE_START_EVENT, onStart);
  }, [scrollRef]);
  useEffect(() => {
    const epoch = previous.epoch;
    if (epoch === 0) return;
    const timer = setTimeout(() => {
      setPrevious((current) =>
        current.epoch !== epoch || current.retainedKeys.size === 0
          ? current
          : { ...current, retainedKeys: new Set() },
      );
    }, previous.duration);
    return () => clearTimeout(timer);
  }, [previous.epoch, previous.duration]);
  return useMemo(() => {
    const indexes = new Set<number>();
    if (previous.retainedKeys.size === 0) return indexes;
    items.forEach((item, index) => {
      if (item.kind === "row" && previous.retainedKeys.has(item.key)) indexes.add(index);
    });
    return indexes;
  }, [items, previous.retainedKeys]);
}
