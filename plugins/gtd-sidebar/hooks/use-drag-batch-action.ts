import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { computeContiguousSelection, type DragBatchActionKind } from "../lib/drag-batch-action";
import { useCommittedEvent } from "./use-committed-event";

interface DragBatchStoreState {
  kind: DragBatchActionKind | null;
  selectedIds: ReadonlySet<string>;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

export interface DragBatchContextValue {
  store: StoreApi<DragBatchStoreState>;
  /**
   * Starts a drag-to-settle / drag-to-wake / drag-to-unsettle gesture from a
   * row's action button. Returns true when the gesture started.
   */
  startDrag(
    kind: DragBatchActionKind,
    anchorThreadId: string,
    event: ReactPointerEvent<HTMLElement>,
  ): boolean;
}

export const DragBatchContext = createContext<DragBatchContextValue | null>(null);

const NO_STORE = createStore<DragBatchStoreState>(() => ({
  kind: null,
  selectedIds: EMPTY_SET,
}));

/**
 * Per-row subscription: only the rows entering or leaving the drag selection
 * re-render, keeping drag-select smooth across large lists with zero layout reads.
 */
export function useDragBatchSelected(threadId: string): DragBatchActionKind | null {
  const ctx = useContext(DragBatchContext);
  return useStore(ctx?.store ?? NO_STORE, (state) =>
    state.kind !== null && state.selectedIds.has(threadId) ? state.kind : null,
  );
}

/** Active drag-batch summary for rendering a non-layout-shifting status pill. */
export function useDragBatchSummary(): { kind: DragBatchActionKind | null; count: number } {
  const ctx = useContext(DragBatchContext);
  const kind = useStore(ctx?.store ?? NO_STORE, (state) => state.kind);
  const count = useStore(ctx?.store ?? NO_STORE, (state) => state.selectedIds.size);
  return { kind, count };
}

export function useStartDragBatch(): DragBatchContextValue["startDrag"] | undefined {
  return useContext(DragBatchContext)?.startDrag;
}

interface ActiveDragSession {
  kind: DragBatchActionKind;
  anchorThreadId: string;
  currentThreadId: string;
  orderedIds: readonly string[];
  eligibleIds: ReadonlySet<string>;
  selectedList: string[];
  movedRows: boolean;
  cleanup: () => void;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Coordinates desktop drag-to-settle, drag-to-unsettle, and drag-to-wake
 * without calling `getBoundingClientRect` or `elementFromPoint` during move:
 * row hits come directly from `event.target.closest("[data-gtd-row]")`.
 */
export function useDragBatchController({
  enabled,
  getCandidates,
  onCommit,
  onAnyDragEnd,
}: {
  enabled: boolean;
  getCandidates: (kind: DragBatchActionKind) => {
    orderedIds: readonly string[];
    eligibleIds: ReadonlySet<string>;
  };
  onCommit: (kind: DragBatchActionKind, threadIds: readonly string[]) => void;
  onAnyDragEnd?: () => void;
}): DragBatchContextValue {
  const [store] = useState(() =>
    createStore<DragBatchStoreState>(() => ({ kind: null, selectedIds: EMPTY_SET })),
  );
  const sessionRef = useRef<ActiveDragSession | null>(null);

  const stopSession = useCommittedEvent((commit: boolean) => {
    const session = sessionRef.current;
    if (session === null) return;
    sessionRef.current = null;
    session.cleanup();
    store.setState({ kind: null, selectedIds: EMPTY_SET });
    if (session.movedRows || !commit) {
      onAnyDragEnd?.();
    }
    if (commit && session.selectedList.length > 0) {
      onCommit(session.kind, session.selectedList);
    }
  });

  // Clean up if the list unmounts or switches to compact viewport mid-drag.
  useEffect(() => {
    if (!enabled) stopSession(false);
  }, [enabled, stopSession]);
  useEffect(() => () => stopSession(false), [stopSession]);

  const startDrag = useCommittedEvent(
    (
      kind: DragBatchActionKind,
      anchorThreadId: string,
      event: ReactPointerEvent<HTMLElement>,
    ): boolean => {
      if (!enabled || event.button > 0) return false;
      event.preventDefault();
      event.stopPropagation();

      stopSession(false);

      const { orderedIds, eligibleIds } = getCandidates(kind);
      const initial = computeContiguousSelection(
        orderedIds,
        anchorThreadId,
        anchorThreadId,
        eligibleIds,
      );
      if (initial.length === 0) return false;

      const onPointerMove = (moveEvent: PointerEvent) => {
        const current = sessionRef.current;
        if (current === null) return;
        const target = moveEvent.target;
        const rowEl =
          target instanceof Element ? target.closest<HTMLElement>("[data-gtd-row]") : null;
        const hoveredId = rowEl?.getAttribute("data-gtd-row") ?? null;
        if (hoveredId === null || hoveredId === current.currentThreadId) return;
        current.currentThreadId = hoveredId;
        if (hoveredId !== current.anchorThreadId) current.movedRows = true;
        const nextList = computeContiguousSelection(
          current.orderedIds,
          current.anchorThreadId,
          hoveredId,
          current.eligibleIds,
        );
        if (!sameIds(current.selectedList, nextList)) {
          current.selectedList = nextList;
          store.setState({ kind: current.kind, selectedIds: new Set(nextList) });
        }
      };

      const onPointerUp = () => stopSession(true);
      const onCancel = () => stopSession(false);
      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key !== "Escape") return;
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        stopSession(false);
      };

      const bindings: readonly [string, EventListener, boolean?][] = [
        ["pointermove", onPointerMove as EventListener],
        ["pointerup", onPointerUp],
        ["pointercancel", onCancel],
        ["keydown", onKeyDown as EventListener, true],
        ["blur", onCancel],
      ];
      for (const [type, fn, capture] of bindings) window.addEventListener(type, fn, capture);

      sessionRef.current = {
        kind,
        anchorThreadId,
        currentThreadId: anchorThreadId,
        orderedIds,
        eligibleIds,
        selectedList: initial,
        movedRows: false,
        cleanup: () => {
          for (const [type, fn, capture] of bindings) window.removeEventListener(type, fn, capture);
        },
      };
      store.setState({ kind, selectedIds: new Set(initial) });
      return true;
    },
  );

  return useMemo(() => ({ store, startDrag }), [store, startDrag]);
}
