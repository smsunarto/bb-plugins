import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";
import type { Task } from "../../shared/contract.js";
import { hasOpenOverlay } from "../../shell/keyboard.js";
import { isImeComposing } from "@bb-plugins/ui/lib/ime-keyboard";
import { isBareKey } from "../../components/task-property-pickers.js";

export interface PendingFocus {
  key: string;
  reveal: boolean;
}

export function readRow(container: HTMLElement, key: string): HTMLButtonElement | null {
  return container.querySelector<HTMLButtonElement>(`[data-open-task="${key}"]`);
}

function isEditableTarget(target: EventTarget | null): target is HTMLElement {
  if (!(target instanceof HTMLElement)) return false;
  return !target.isContentEditable && !target.closest('input, textarea, select, [role="textbox"]');
}

function navDirection(key: string): 1 | -1 | null {
  const lower = key.toLowerCase();
  if (lower === "j" || lower === "arrowdown") return 1;
  if (lower === "k" || lower === "arrowup") return -1;
  return null;
}

function nextFocusIndex(
  orderedTasks: readonly Task[],
  currentKey: string | undefined,
  direction: 1 | -1,
): number {
  const current = orderedTasks.findIndex(({ key }) => key === currentKey);
  if (current === -1) return direction < 0 ? orderedTasks.length - 1 : 0;
  return Math.min(orderedTasks.length - 1, Math.max(0, current + direction));
}

interface ListKeyboardNavigationOptions {
  listRef: RefObject<HTMLDivElement | null>;
  scrollRef: RefObject<HTMLDivElement | null>;
  getPendingFocus: () => PendingFocus | null;
  setPendingFocus: (next: PendingFocus | null) => void;
  orderedTasks: readonly Task[];
  groups: readonly { rows: readonly { task: Task }[] }[];
  viewport: { headerHeight: number; rowHeight: number; height: number };
  selectedCount: number;
  onClearSelection: () => void;
}

export function useListKeyboardNavigation({
  listRef,
  scrollRef,
  getPendingFocus,
  setPendingFocus,
  orderedTasks,
  groups,
  viewport,
  selectedCount,
  onClearSelection,
}: ListKeyboardNavigationOptions): void {
  const moveFocus = (currentKey: string | undefined, direction: 1 | -1) => {
    const index = nextFocusIndex(orderedTasks, currentKey, direction);
    const next = orderedTasks[index];
    const container = scrollRef.current;
    if (!next || !container) return;
    const row = readRow(container, next.key);
    if (row) {
      setPendingFocus(null);
      row.focus({ preventScroll: true });
      row.scrollIntoView?.({ block: "nearest" });
      return;
    }
    const groupIndex = groups.findIndex((group) =>
      group.rows.some((entry) => entry.task.id === next.id),
    );
    setPendingFocus({ key: next.key, reveal: true });
    container.scrollTop = Math.max(
      0,
      viewport.headerHeight * (groupIndex + 1) + viewport.rowHeight * index - viewport.height / 2,
    );
  };

  const handlerRef = useRef<(event: KeyboardEvent) => void>(() => {});
  useLayoutEffect(() => {
    handlerRef.current = (event) => {
      const container = scrollRef.current;
      if (!container || event.defaultPrevented || isImeComposing(event) || !isBareKey(event))
        return;
      if (!isEditableTarget(event.target)) return;
      const target = event.target;
      const page = listRef.current?.closest("[data-scott-tasks-page]");
      if (target !== document.body && !page?.contains(target)) return;
      if (hasOpenOverlay()) return;

      const rowKey =
        target.dataset.openTask ?? target.closest<HTMLElement>("[data-task-key]")?.dataset.taskKey;
      if (event.key === "Escape" && selectedCount > 0) {
        event.preventDefault();
        onClearSelection();
        if (target.matches('[role="checkbox"]') && rowKey) {
          readRow(container, rowKey)?.focus({ preventScroll: true });
        }
        return;
      }

      const direction = navDirection(event.key);
      if (direction === null) return;
      event.preventDefault();
      const focusedKey = rowKey ?? (target === container ? getPendingFocus()?.key : undefined);
      moveFocus(focusedKey, direction);
    };
  });

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => handlerRef.current(event);
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
}
