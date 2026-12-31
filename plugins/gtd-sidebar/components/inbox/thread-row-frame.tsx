import { RowShimmer } from "../shimmer";
import {
  createContext,
  useContext,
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
import { blockedLine } from "../../lib/blocked-line";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import {
  SELECTED_TINT,
  ThreadSelectionContext,
  useIsThreadSelected,
} from "../../hooks/use-thread-selection";
import { hasUnreadReply } from "../../lib/inbox-tree";
import { compactShelfInset, depthStep } from "../../lib/inbox-window";
import { useThreadRename, type ThreadRename } from "./inline-rename";
import { openMenuFromKeyboard } from "./menu-surface";
import { LIST_HOVER_TRANSITION, ROW_HOVER, ROW_HOVER_FILL } from "./row-motion";
import { ROW_MENU_ATTRIBUTE, useRowMenuState, type RowMenuState } from "./row-menu";
import { useRowDescribedBy } from "./status-slot";
import type { DispatchRowCommand } from "./thread-actions";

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
  /** Why the thread marked itself blocked. */
  blockedReason: string | undefined;
  blockedId: string;
}

export function useThreadRowState(
  thread: PluginSidebarThread,
  statusThread: PluginSidebarThread,
  isUnread: boolean,
  blockedReason?: string,
): ThreadRowState {
  const title = thread.displayTitle;
  const rename = useThreadRename(thread.id, title);
  const menuState = useRowMenuState(thread.id);
  const shortcut = useSidebarThreadShortcut(thread.id);
  const unreadId = useId();
  const statusId = useId();
  const blockedId = useId();
  const status = useRowDescribedBy(statusId, unreadId, {
    thread: statusThread,
    isUnread,
    shortcut,
  });
  return {
    title,
    rename,
    menuState,
    shortcut,
    unreadId,
    statusId,
    describedBy: blockedReason === undefined ? status : `${status} ${blockedId}`,
    blockedReason,
    blockedId,
  };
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
export function compactRowPaddingLeft(depth: number): string {
  return `${compactShelfInset + depth * depthStep}px`;
}

export function threadRowStyle(depth: number, isCompactViewport: boolean): CSSProperties {
  return {
    "--gtd-depth": depth,
    ...(isCompactViewport
      ? { paddingLeft: `calc(${compactRowPaddingLeft(depth)} + var(--gtd-family-inset, 0px))` }
      : {}),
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

/**
 * Where a row's title starts; app.css gives each its inset, and places the
 * chevron in the machine's column or, on a row that has one, a column before it.
 * `flat` and `project` are the thread column with projects ungrouped and
 * grouped. A Captain, and a row beside the folders on a parked shelf, starts at
 * the folders' names: `shelf`, or `shared` when a family needs room for both a
 * chevron and a machine.
 */
export type RowColumns = "flat" | "project" | "shelf" | "shared";

export function threadColumns(grouped: boolean): RowColumns {
  return grouped ? "project" : "flat";
}

/** `waiting` is a family whose columns hang on a machine not known yet. */
export const FamilyColumns = createContext<RowColumns | "waiting">("flat");

/** True inside the Shelved group, whose Captains the user hid. */
export const ShelvedRows = createContext(false);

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
  /** A guide line runs in the column of a parent at its depth. */
  const under = (parentDepth: number) => ({ "--gtd-depth": parentDepth }) as CSSProperties;
  const passing: number[] = [];
  for (let level = 0; level < guides.length; level++) {
    if (guides[level] === "1") passing.push(level);
  }
  return (
    <>
      {!mobile && depth > 0 ? (
        <span aria-hidden className="gtd-tree-guides">
          {passing.map((level) => (
            <span key={level} className="gtd-tree-line" style={under(level)} />
          ))}
          <span
            className={cn("gtd-tree-line", lastChild && "gtd-tree-line-last")}
            style={under(depth - 1)}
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
  const { title, rename, shortcut, unreadId, statusId, describedBy, blockedReason, blockedId } =
    rowState;
  const columns = useContext(FamilyColumns);
  const selection = useContext(ThreadSelectionContext);
  const isSelected = useIsThreadSelected(thread.id);
  const selectedId = `${statusId}-selected`;
  if (columns === "waiting") {
    return <RowShimmer columns="shelf" className="w-2/3" isCompactViewport={isCompactViewport} />;
  }
  return (
    <div
      ref={containerRef}
      {...containerProps}
      {...{ [ROW_MENU_ATTRIBUTE]: thread.id }}
      data-gtd-selected={isSelected ? "" : undefined}
      data-sidebar-rename-row=""
      data-gtd-columns={columns}
      data-action-count={actionCount}
      // A Shift-click would select text. Not under the rename editor, which
      // needs it.
      className={cn(
        className,
        SELECTED_TINT,
        selection !== null && !rename.isEditing && "select-none",
      )}
      style={threadRowStyle(depth, isCompactViewport)}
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
        aria-describedby={isSelected ? `${selectedId} ${describedBy}` : describedBy}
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
          if (rename.isEditing || selection?.click([thread.id], event)) return;
          command({
            kind: "open",
            threadId: thread.id,
            split: event.metaKey || event.ctrlKey,
          });
        }}
        className={cn("absolute inset-0 cursor-pointer", anchorClassName ?? "rounded-xl")}
      />
      {isSelected ? (
        <span id={selectedId} className="sr-only">
          Selected
        </span>
      ) : null}
      {isUnread ? (
        <span id={unreadId} className="sr-only">
          {hasUnreadReply(thread) ? "Unread response" : "Unread response in subthreads"}
        </span>
      ) : null}
      {blockedReason === undefined ? null : (
        <span id={blockedId} className="sr-only">
          {blockedLine(blockedReason)}
        </span>
      )}
      {children}
    </div>
  );
}
