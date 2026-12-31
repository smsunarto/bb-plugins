import { createContext, useContext, useEffect, useLayoutEffect, useState } from "react";
import type { MouseEvent } from "react";
import { useStore } from "zustand";
import { ThreadSelection } from "../lib/thread-selection";

/** The list's selection; null where rows are not selected, as on a phone. */
export const ThreadSelectionContext = createContext<ThreadSelection | null>(null);

/** Stands in where there is no selection, so a row's hooks stay the same. */
const EMPTY = new ThreadSelection();

/** The selection over the list as it draws, `threadIds` in order. */
export function useListSelection(
  threadIds: readonly string[],
  openThreadId: string | null,
  enabled: boolean,
): ThreadSelection | null {
  const [selection] = useState(() => new ThreadSelection());
  useLayoutEffect(() => {
    selection.follow(threadIds, openThreadId);
    if (!enabled) selection.clear();
  }, [selection, threadIds, openThreadId, enabled]);
  return enabled ? selection : null;
}

/**
 * The accent over whatever a selected row already draws, so the open thread
 * and a hover still show through. Important, because app.css sets some row
 * fills with the `background` shorthand.
 */
export const SELECTED_TINT =
  "data-gtd-selected:bg-linear-to-b! data-gtd-selected:from-timeline-accent/25 data-gtd-selected:to-timeline-accent/25";

/** Under the tint, a row's title and time take the tone a title has on an open row. app.css does it for a header's name. */
export const SELECTED_TEXT = "in-data-gtd-selected:text-sidebar-accent-foreground";

/** Whether the row is selected; the row draws again only when that changes. */
export function useIsThreadSelected(threadId: string): boolean {
  const selection = useContext(ThreadSelectionContext) ?? EMPTY;
  return useStore(selection.store, ({ ids }) => ids.has(threadId));
}

/** The selected ids while `enabled`; draws again only then. */
export function useSelectedIds(
  selection: ThreadSelection | null,
  enabled: boolean,
): ReadonlySet<string> | null {
  return useStore((selection ?? EMPTY).store, ({ ids }) => (enabled ? ids : null));
}

/** A project's or group's header, which stands for all its threads; one with none only clears. */
export function useHeaderSelection(threadIds: readonly string[]) {
  const selection = useContext(ThreadSelectionContext) ?? EMPTY;
  const isSelected = useStore(
    selection.store,
    ({ ids }) => threadIds.length > 0 && threadIds.every((id) => ids.has(id)),
  );
  return {
    /** Marks the header, for its fill and for the list's menu. */
    attributes: { "data-gtd-selected": isSelected ? "" : undefined },
    clear: () => selection.clear(),
    /** Runs `onToggle` for a plain click; a Shift-click selects instead. */
    onClick: (onToggle: () => void) => (event: MouseEvent) => {
      if (selection !== EMPTY && event.shiftKey && threadIds.length > 0) {
        selection.click(threadIds, event);
        return;
      }
      selection.clear();
      onToggle();
    },
  };
}

/** Where a press leaves the selection alone: it answers itself, or acts on the selection. */
const KEEPS_SELECTION =
  '[data-gtd-menu-row], .gtd-project-group-header, [role="menu"], [data-radix-popper-content-wrapper], [role="dialog"], [role="alertdialog"], [data-sonner-toaster]';

/** Escape, or a press anywhere else, clears the selection. Listens only while there is one. */
export function useDismissSelection(selection: ThreadSelection): number {
  const count = useStore(selection.store, ({ ids }) => ids.size);
  const isActive = count > 0;
  useEffect(() => {
    if (!isActive) return;
    const onKeyDown = (event: KeyboardEvent) => {
      // A menu or dialog that closes on this Escape has claimed it.
      if (event.key === "Escape" && !event.isComposing && !event.defaultPrevented) {
        selection.clear();
      }
    };
    const onPointerDown = ({ target }: PointerEvent) => {
      if (target instanceof Element && target.closest(KEEPS_SELECTION) !== null) return;
      selection.clear();
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [isActive, selection]);
  return count;
}
