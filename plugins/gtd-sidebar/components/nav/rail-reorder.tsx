import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
  type Modifier,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  experimental_SidebarNavigationIcon as NavigationIcon,
  type ExperimentalSidebarNavigationItem as Item,
} from "@get-bb/plugin-sdk/app";
import { usePrefersReducedMotion } from "@bb-plugins/ui/hooks/use-media-query";
import { usePortalScopeProps } from "@bb-plugins/ui/lib/portal-scope";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import { DRAG_DISTANCE_PX } from "../../hooks/use-nest-drag";

// Module constants, so dnd-kit's context keeps its identity between renders.
const SENSOR_OPTIONS = { activationConstraint: { distance: DRAG_DISTANCE_PX } };
/** Linear's rail: the neighbors slide and the icon settles at this pace. */
const SLIDE = { duration: 150, easing: "ease" };
const VERTICAL: Modifier[] = [({ transform }) => ({ ...transform, x: 0 })];
/**
 * dnd-kit takes where the lifted copy first appears for where the drag began, and adds the
 * pointer's way to it. A quick drag's first moves can be part of that first render and would
 * count twice, so the copy appears in its icon's place. It is measured and moved before a paint.
 */
const FROM_ITS_PLACE: Modifier[] = [
  ({ transform, overlayNodeRect }) => (overlayNodeRect ? transform : { ...transform, x: 0, y: 0 }),
];
/** RailReorder has its own status line, which the keyboard uses too. */
const quiet = () => undefined;
const ACCESSIBILITY = {
  announcements: { onDragStart: quiet, onDragOver: quiet, onDragEnd: quiet, onDragCancel: quiet },
  screenReaderInstructions: { draggable: "" },
};

interface Reorder {
  /** False in the phone layout and until the saved settings are known. */
  enabled: boolean;
  lifted: boolean;
  step: (id: string, by: 1 | -1) => void;
}
const ReorderContext = createContext<Reorder>({ enabled: false, lifted: false, step: () => {} });

/** Whether an icon is being dragged. */
export const useIconLifted = () => useContext(ReorderContext).lifted;

/** Cmd on a Mac, where Ctrl-press is a right-click, and Ctrl elsewhere. */
function isReorderPress(event: PointerEvent): boolean {
  if (event.pointerType === "touch") return false;
  return /^(Mac|iP)/.test(navigator.platform) ? event.metaKey : event.ctrlKey;
}

/** Ends a press whose release may never be seen. dnd-kit cancels its drag on this, too. */
const cancelPress = () => void document.dispatchEvent(new PointerEvent("pointercancel"));

/**
 * Drops every click from the start of a drag until its button is released.
 * dnd-kit stops doing so soon after Escape, while the button can still be down.
 * Abort the result to end it sooner.
 */
function holdClicks(): AbortController {
  const released = new AbortController();
  const on = (type: string, listener: (event: Event) => void) =>
    window.addEventListener(type, listener, { capture: true, signal: released.signal });
  // The browser sends the click along with the release.
  const release = () => setTimeout(() => released.abort());
  on("pointerup", release);
  on("pointercancel", release);
  on("pointerdown", () => released.abort());
  on("visibilitychange", cancelPress);
  on("blur", (event) => {
    // An element's blur passes here too.
    if (event.target === window) cancelPress();
  });
  on("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  return released;
}

/** The rail's column of icons, in which the pinned `items` can be moved. */
export function RailReorder({
  items,
  enabled,
  onReorder,
  className,
  children,
}: {
  items: readonly Item[];
  enabled: boolean;
  onReorder: (ids: readonly string[]) => void;
  className: string;
  children: ReactNode;
}) {
  const [lifted, setLifted] = useState<Item | null>(null);
  const [status, setStatus] = useState("");
  const column = useRef<HTMLDivElement>(null);
  const bounds = useRef<DOMRect | null>(null);
  const hold = useRef<AbortController | null>(null);
  const portalScope = usePortalScopeProps();
  const reducedMotion = usePrefersReducedMotion();
  const sensors = useSensors(useSensor(PointerSensor, SENSOR_OPTIONS));
  // A new badge brings new items. The same ids in the same order redraw no icon.
  const sequence = JSON.stringify(items.map((item) => item.id));
  const ids = useMemo<string[]>(() => JSON.parse(sequence), [sequence]);
  useEffect(
    () => () => {
      if (hold.current && !hold.current.signal.aborted) cancelPress();
    },
    [],
  );
  useLayoutEffect(() => {
    if (!lifted) return;
    // Escape ends the drag and nothing else.
    const keep = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") event.preventDefault();
    };
    window.addEventListener("keydown", keep, true);
    return () => window.removeEventListener("keydown", keep, true);
  }, [lifted]);

  const move = useCommittedEvent((id: string, to: number) => {
    const from = ids.indexOf(id);
    if (!enabled || from < 0 || to < 0 || to >= ids.length || to === from) return;
    onReorder(arrayMove(ids, from, to));
    setStatus(`${items[from]!.label} moved to ${to + 1} of ${ids.length}`);
  });
  const reorder = useMemo<Reorder>(
    () => ({
      enabled,
      lifted: lifted !== null,
      step: (id, by) => move(id, ids.indexOf(id) + by),
    }),
    [enabled, lifted, ids, move],
  );
  // The pointer's own place counts: the icon it carries never leaves the rail sideways.
  const collision = useCallback<CollisionDetection>((args) => {
    const at = args.pointerCoordinates;
    const rail = bounds.current;
    if (!at || !rail) return [];
    const across = at.x >= rail.left && at.x <= rail.right;
    const along = at.y >= rail.top && at.y <= rail.bottom;
    return across && along ? closestCenter(args) : [];
  }, []);

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collision}
      modifiers={VERTICAL}
      accessibility={ACCESSIBILITY}
      onDragStart={({ active }: DragStartEvent) => {
        hold.current?.abort();
        hold.current = holdClicks();
        bounds.current = column.current!.closest("nav")!.getBoundingClientRect();
        setLifted(items.find((item) => item.id === active.id) ?? null);
      }}
      onDragCancel={() => setLifted(null)}
      onDragEnd={({ active, over }: DragEndEvent) => {
        setLifted(null);
        if (over) move(String(active.id), ids.indexOf(String(over.id)));
      }}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ReorderContext.Provider value={reorder}>
          <div ref={column} className={className} data-gtd-rail-dragging={lifted ? "" : undefined}>
            {children}
          </div>
        </ReorderContext.Provider>
      </SortableContext>
      <output className="sr-only">{status}</output>
      {createPortal(
        <div {...portalScope}>
          <DragOverlay modifiers={FROM_ITS_PLACE} dropAnimation={reducedMotion ? null : SLIDE}>
            {lifted && (
              <div className="gtd-tile gtd-rail-lifted">
                <NavigationIcon icon={lifted.icon} className="size-3.5" />
              </div>
            )}
          </DragOverlay>
        </div>,
        document.body,
      )}
    </DndContext>
  );
}

/** What makes a pinned icon's button movable, given the button's own props. */
export function useMovableTile(
  id: string,
  own: {
    onPointerDown?: (event: PointerEvent<HTMLElement>) => void;
    "aria-keyshortcuts"?: string | undefined;
  },
) {
  const { enabled, step } = useContext(ReorderContext);
  const reducedMotion = usePrefersReducedMotion();
  const { setNodeRef, listeners, transform, transition, isDragging } = useSortable({
    id,
    disabled: !enabled,
    transition: reducedMotion ? null : SLIDE,
  });
  return {
    ref: setNodeRef,
    style: { transform: CSS.Translate.toString(transform), transition },
    "data-gtd-lifted": isDragging ? "" : undefined,
    "aria-keyshortcuts":
      [own["aria-keyshortcuts"], enabled && "Alt+ArrowUp Alt+ArrowDown"]
        .filter(Boolean)
        .join(" ") || undefined,
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      // A reorder press never also starts bb's drag to a split pane.
      if (isReorderPress(event)) listeners?.onPointerDown?.(event);
      else own.onPointerDown?.(event);
    },
    // Linear's "Move one position up" and "down".
    onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
      const by = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : null;
      if (!enabled || !by || !event.altKey) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
      event.preventDefault();
      event.stopPropagation();
      const tile = event.currentTarget;
      flushSync(() => step(id, by));
      tile.scrollIntoView({ block: "nearest" });
    },
  };
}
