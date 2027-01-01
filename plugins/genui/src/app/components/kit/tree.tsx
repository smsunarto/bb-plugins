// A WAI-ARIA tree: roving focus, keyboard navigation and indent guides.
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { useRef, useState } from "react";

/** Per tree level, in px. */
export const TREE_INDENT = 16;

/** Vertical indent guide lines for one WAI-ARIA `treeitem` at `depth`. */
export function TreeIndentGuides({ depth, rowPad }: { depth: number; rowPad: number }) {
  const guideOffset = rowPad + 7;
  return Array.from({ length: depth }, (_, level) => (
    <span
      key={level}
      aria-hidden
      className="pointer-events-none absolute inset-y-0 w-px bg-border"
      style={{ left: level * TREE_INDENT + guideOffset }}
    />
  ));
}

export function TreeChevron({ open }: { open: boolean }) {
  return (
    <Icon
      name="ChevronRight"
      aria-hidden
      className={cn(
        "size-3 transition-transform duration-150 motion-reduce:transition-none",
        open && "rotate-90",
      )}
    />
  );
}

/** Roving focus, DOM refs, and ArrowDown/ArrowUp/Home/End keys for a WAI-ARIA `role="tree"`. */
export function useTreeFocus<R>(rows: readonly R[], getId: (row: R) => string) {
  const [focused, setFocused] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const tabStop = rows.some((row) => getId(row) === focused)
    ? focused
    : rows[0]
      ? getId(rows[0])
      : null;
  const rowRef = (id: string) => (el: HTMLDivElement | null) => {
    if (el === null) rowRefs.current.delete(id);
    else rowRefs.current.set(id, el);
  };
  const focusRow = (row: R | undefined) => {
    if (row === undefined) return;
    const id = getId(row);
    setFocused(id);
    rowRefs.current.get(id)?.focus();
  };
  const moveFocus = (key: string, index: number): boolean => {
    if (key === "ArrowDown") focusRow(rows[index + 1]);
    else if (key === "ArrowUp") focusRow(rows[index - 1]);
    else if (key === "Home") focusRow(rows[0]);
    else if (key === "End") focusRow(rows[rows.length - 1]);
    else return false;
    return true;
  };
  return { focused, setFocused, tabStop, rowRef, focusRow, moveFocus };
}
