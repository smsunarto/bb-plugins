import {
  useId,
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
} from "react";
import {
  experimental_useSidebarThreadSplit as useSidebarThreadSplit,
  useSidebarThreadShortcut,
  type PluginSidebarThread,
  type PluginSidebarThreadShortcut,
} from "@get-bb/plugin-sdk/app";
import { Icon } from "../hugeicon";
import { cn } from "@bb-plugins/ui/utils";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import { useThreadRename, type ThreadRename } from "./inline-rename";
import { openMenuFromKeyboard } from "./menu-surface";
import { LIST_HOVER_TRANSITION, ROW_HOVER, ROW_HOVER_FILL } from "./row-motion";
import { ROW_MENU_ATTRIBUTE, useRowMenuState, type RowMenuState } from "./row-menu";
import { useRowDescribedBy } from "./status-slot";
import type { DispatchRowCommand } from "./thread-actions";

/** Horizontal step per nesting level, in px. Mirrors --gtd-depth-step in app.css. */
const DEPTH_STEP = 16;
/** The touch disclosure column: app.css `.gtd-disclosure-touch` width. */
const MOBILE_DISCLOSURE_WIDTH = 32;

export function useThreadSplit(threadId: string) {
  const { splitProps, layout } = useSidebarThreadSplit(threadId);
  const onSplitPointerDown = useCommittedEvent((event: PointerEvent<HTMLElement>) => {
    splitProps.onPointerDown?.(event);
  });
  return {
    layout,
    onSplitPointerDown: splitProps.onPointerDown ? onSplitPointerDown : undefined,
  };
}

export interface ThreadRowState {
  title: string;
  rename: ThreadRename;
  menuState: RowMenuState;
  shortcut: PluginSidebarThreadShortcut | null;
  unreadId: string;
  statusId: string;
  describedBy: string;
}

export function useThreadRowState(
  thread: PluginSidebarThread,
  statusThread: PluginSidebarThread,
  isUnread: boolean,
): ThreadRowState {
  const title = thread.displayTitle;
  const rename = useThreadRename(thread.id, title);
  const menuState = useRowMenuState(thread.id);
  const shortcut = useSidebarThreadShortcut(thread.id);
  const unreadId = useId();
  const statusId = useId();
  const describedBy = useRowDescribedBy(statusId, unreadId, {
    thread: statusThread,
    isUnread,
    shortcut,
  });
  return { title, rename, menuState, shortcut, unreadId, statusId, describedBy };
}

/**
 * A touch row mutes iOS's link callout and text selection under a hold
 * (app.css). Not while it is renamed: the editor's input would inherit it.
 */
export function touchRowClass(isCompactViewport: boolean, isEditing: boolean): string | false {
  return isCompactViewport && !isEditing && "gtd-touch-row";
}

/**
 * How the list's menu shows on a row, shared by cards and slim rows. The row
 * a desktop menu is open for takes the hover fill, so the menu's subject stays
 * marked once the pointer is on the menu; a held press paints nothing. The
 * touch sheet draws a lifted copy of its row, so the row itself steps out.
 */
export function rowMenuFill(
  menuState: RowMenuState,
  isActive: boolean,
  isCompactViewport: boolean,
): (string | false)[] {
  return [
    menuState === "open" && !isActive && ROW_HOVER_FILL,
    menuState === "open" && isCompactViewport && "opacity-0",
  ];
}

/**
 * A compact-viewport row's left padding, shared by cards and slim rows so a
 * family keeps its columns when it moves between shelves.
 */
export function compactRowPaddingLeft(depth: number, childCount: number): string {
  return depth > 0 || childCount > 0
    ? `calc(${MOBILE_DISCLOSURE_WIDTH + 8 + depth * DEPTH_STEP}px + var(--gtd-group-indent, 0px))`
    : "calc(24px + var(--gtd-leaf-group-indent, 0px))";
}

export function threadRowStyle(
  depth: number,
  childCount: number,
  isCompactViewport: boolean,
): CSSProperties {
  return {
    "--gtd-depth": depth,
    ...(isCompactViewport ? { paddingLeft: compactRowPaddingLeft(depth, childCount) } : {}),
  } as CSSProperties;
}

export function threadRowBaseClass({
  isCompactViewport,
  isActive,
  menuState,
  isEditing,
}: {
  isCompactViewport: boolean;
  isActive: boolean;
  menuState: RowMenuState;
  isEditing: boolean;
}): string {
  return cn(
    "relative rounded-xl px-2",
    !isCompactViewport && "gtd-thread-row",
    touchRowClass(isCompactViewport, isEditing),
    LIST_HOVER_TRANSITION,
    isActive ? "bg-surface-selected" : ROW_HOVER,
    ...rowMenuFill(menuState, isActive, isCompactViewport),
  );
}

/**
 * The id of the panel holding a thread's children, which its disclosure
 * names in `aria-controls`. A thread shows once in the list, so its id is
 * unique.
 */
export function familyPanelId(threadId: string): string {
  return `gtd-family-${threadId}`;
}

export function ThreadHierarchy({
  threadId,
  title,
  depth,
  childCount,
  expanded,
  guides,
  lastChild,
  mobile,
  toggleThread,
}: {
  threadId: string;
  title: string;
  depth: number;
  childCount: number;
  expanded: boolean;
  guides: string;
  lastChild: boolean;
  mobile: boolean;
  toggleThread: (threadId: string) => void;
}) {
  const guideOffsets: number[] = [];
  for (let level = 0; level < guides.length; level++) {
    if (guides[level] === "1") guideOffsets.push(12 + level * DEPTH_STEP);
  }
  return (
    <>
      {!mobile && depth > 0 ? (
        <span aria-hidden className="gtd-tree-guides">
          {guideOffsets.map((left) => (
            <span key={left} className="gtd-tree-line" style={{ left }} />
          ))}
          <span
            className={cn("gtd-tree-line", lastChild && "gtd-tree-line-last")}
            style={{ left: 12 + (depth - 1) * DEPTH_STEP }}
          />
        </span>
      ) : null}
      {childCount > 0 ? (
        <button
          type="button"
          className={cn("gtd-disclosure", mobile && "gtd-disclosure-touch")}
          aria-label={`${expanded ? "Collapse" : "Expand"} children of ${title}`}
          aria-expanded={expanded}
          aria-controls={familyPanelId(threadId)}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            toggleThread(threadId);
          }}
        >
          <Icon
            name="ChevronDown"
            className={cn(
              "gtd-chevron-motion",
              mobile ? "size-4" : "size-3",
              !expanded && "-rotate-90",
            )}
          />
        </button>
      ) : null}
    </>
  );
}

interface TreeNavProps {
  parentId: string | null;
  childCount: number;
  expanded: boolean;
  toggleThread: (threadId: string) => void;
  onNestPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onNestKeyDown?: (event: KeyboardEvent<HTMLElement>) => void;
  nestActive?: boolean;
}

function handleTreeKeyDown(
  event: KeyboardEvent<HTMLAnchorElement>,
  threadId: string,
  nav: TreeNavProps,
): void {
  nav.onNestKeyDown?.(event);
  if (nav.nestActive) return;
  const tree =
    event.currentTarget.closest("[data-sidebar-thread-tree]") ??
    // A family's own list holds only its children, not their parent.
    event.currentTarget.closest("ul:not([data-gtd-family])");
  const rows = Array.from(
    tree?.querySelectorAll<HTMLAnchorElement>("[data-sidebar-thread-id]") ?? [],
  );
  let focusId: string | null = null;
  if (event.key === "ArrowRight" && nav.childCount > 0) {
    event.preventDefault();
    if (!nav.expanded) nav.toggleThread(threadId);
    else {
      focusId = rows[rows.indexOf(event.currentTarget) + 1]?.dataset.sidebarThreadId ?? null;
    }
  } else if (event.key === "ArrowLeft") {
    event.preventDefault();
    if (nav.expanded) nav.toggleThread(threadId);
    else focusId = nav.parentId;
  }
  if (focusId) rows.find((row) => row.dataset.sidebarThreadId === focusId)?.focus();
}

export interface ThreadRowFrameProps {
  thread: PluginSidebarThread;
  rowState: ThreadRowState;
  isUnread: boolean;
  isActive: boolean;
  isCompactViewport: boolean;
  depth: number;
  childCount: number;
  expanded: boolean;
  guides: string;
  lastChild: boolean;
  toggleThread: (threadId: string) => void;
  command: DispatchRowCommand;
  actionCount: number;
  className: string;
  anchorClassName?: string;
  onSplitPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  treeNav?: TreeNavProps;
  containerRef?: Ref<HTMLDivElement>;
  containerProps?: HTMLAttributes<HTMLDivElement> & Record<`data-${string}`, string | undefined>;
  children: ReactNode;
}

/**
 * Shared row shell for active thread cards and parked slim rows: container
 * attributes, hierarchy guides/disclosure, full-bleed shortcut/rename anchor,
 * and screen-reader unread label.
 */
export function ThreadRowFrame({
  thread,
  rowState,
  isUnread,
  isActive,
  isCompactViewport,
  depth,
  childCount,
  expanded,
  guides,
  lastChild,
  toggleThread,
  command,
  actionCount,
  className,
  anchorClassName,
  onSplitPointerDown,
  treeNav,
  containerRef,
  containerProps,
  children,
}: ThreadRowFrameProps) {
  const { title, rename, shortcut, unreadId, describedBy } = rowState;
  return (
    <div
      ref={containerRef}
      {...containerProps}
      {...{ [ROW_MENU_ATTRIBUTE]: thread.id }}
      data-sidebar-rename-row=""
      data-action-count={actionCount}
      className={className}
      style={threadRowStyle(depth, childCount, isCompactViewport)}
    >
      <ThreadHierarchy
        threadId={thread.id}
        title={title}
        depth={depth}
        childCount={childCount}
        expanded={expanded}
        guides={guides}
        lastChild={lastChild}
        mobile={isCompactViewport}
        toggleThread={toggleThread}
      />
      {/* oxlint-disable-next-line jsx-a11y/anchor-is-valid -- must stay an
       anchor: the shortcut-target contract and modifier-click
       split-open both depend on it. A button breaks each. */}
      <a
        data-sidebar-thread-shortcut-target=""
        data-sidebar-thread-id={thread.id}
        data-sidebar-rename-anchor=""
        href="#"
        aria-label={title}
        aria-describedby={describedBy}
        aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
        aria-current={isActive ? "page" : undefined}
        onKeyDown={(event) => {
          if (!isCompactViewport && !treeNav?.nestActive && openMenuFromKeyboard(event)) return;
          if (treeNav) handleTreeKeyDown(event, thread.id, treeNav);
        }}
        onPointerDown={
          treeNav?.onNestPointerDown || onSplitPointerDown
            ? (event) => {
                treeNav?.onNestPointerDown?.(event);
                onSplitPointerDown?.(event);
              }
            : undefined
        }
        onClick={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          if (rename.isEditing) return;
          command({
            kind: "open",
            threadId: thread.id,
            split: event.metaKey || event.ctrlKey,
          });
        }}
        className={cn("absolute inset-0 cursor-pointer", anchorClassName ?? "rounded-xl")}
      />
      {isUnread ? (
        <span id={unreadId} className="sr-only">
          {thread.isUnread ? "Unread response" : "Unread response in subthreads"}
        </span>
      ) : null}
      {children}
    </div>
  );
}
