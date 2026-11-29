import {
  memo,
  useCallback,
  useId,
  useMemo,
  type KeyboardEvent,
  type PointerEvent,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  experimental_ThreadRowMetadata as ThreadRowMetadata,
  experimental_useSidebarThreadSplit as useSidebarThreadSplit,
  useSidebarThreadShortcut,
  type PluginSidebarThread,
  type PluginSidebarThreadShortcut,
} from "@get-bb/plugin-sdk/app";
import { Icon, type IconName } from "../hugeicon";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { cn } from "../../lib/utils";
import { openMenuFromKeyboard } from "./menu-surface";
import { useThreadRename, type ThreadRename } from "./inline-rename";
import { LIST_HOVER_TRANSITION } from "./row-motion";
import { ROW_MENU_ATTRIBUTE, useRowMenuState, type RowMenuState } from "./row-menu";
import { SwipeableThreadRow, type SwipeAction } from "./swipe-row";
import {
  findThreadAction,
  rowActionPlan,
  SNOOZE_TOMORROW_LABEL,
  type ActiveThreadShelf,
  type DispatchRowCommand,
  type ThreadActionPlan,
} from "./thread-actions";
import { STATUS_SLOT_CLASS, StatusOrTime, useRowDescribedBy } from "./status-slot";
import { FadingText, HostLead, NAMING_TITLE_CLASS } from "./thread-details";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import { useNestRow, type SidebarDragApi } from "../../hooks/use-nest-drag";
import { isLongLivedThread } from "../../lib/long-lived";

/** Horizontal step per nesting level, in px. Mirrors --gtd-depth-step in app.css. */
const DEPTH_STEP = 16;
/** The touch disclosure column: app.css `.gtd-disclosure-touch` width. */
const MOBILE_DISCLOSURE_WIDTH = 32;

interface ThreadCardProps {
  thread: PluginSidebarThread;
  isUnread: boolean;
  shelf: ActiveThreadShelf;
  depth: number;
  parentId: string | null;
  childCount: number;
  expanded: boolean;
  guides: string;
  lastChild: boolean;
  statusThread: PluginSidebarThread;
  toggleThread: (threadId: string) => void;
  isActive: boolean;
  isNaming?: boolean;
  /** False while the thread is working or blocked on the user. */
  canPark: boolean;
  isCompactViewport: boolean;
  command: DispatchRowCommand;
  /** Sidebar drag state; absent on compact viewports, where there is no drag. */
  drag?: SidebarDragApi;
  /** Whether the row being dragged may drop here, per the tree's cycle guard. */
  dropAllowed: boolean;
  /** Items in this Captain's Needs you banner; 0 for every other thread. */
  needsYou: number;
}

export const ThreadCard = memo(function ThreadCard(props: ThreadCardProps) {
  const { splitProps, layout } = useSidebarThreadSplit(props.thread.id);
  const onSplitPointerDown = useCommittedEvent((event: PointerEvent<HTMLElement>) => {
    splitProps.onPointerDown?.(event);
  });
  // Drag source and drop target both; see use-nest-drag for how this shares
  // the anchor's pointerdown with bb's split gesture. Subscribed here, not in
  // the body, so dnd-kit's context churn re-runs this wrapper only: the body
  // sees committed handlers (dnd-kit rebuilds its listeners on every context
  // render) and two booleans.
  const nestRow = useNestRow(props.thread.id, props.dropAllowed, props.drag === undefined);
  const { setDragRef, setDropRef } = nestRow;
  const onNestPointerDown = useCommittedEvent((event: PointerEvent<HTMLElement>) => {
    nestRow.listeners?.onPointerDown?.(event);
  });
  const onNestKeyDown = useCommittedEvent((event: KeyboardEvent<HTMLElement>) => {
    nestRow.listeners?.onKeyDown?.(event);
  });
  const setNestRef = useCallback(
    (node: HTMLDivElement | null) => {
      setDragRef(node);
      setDropRef(node);
    },
    [setDragRef, setDropRef],
  );
  return (
    <ThreadCardBody
      {...props}
      isOpenInSplit={layout !== null}
      isFocusedInSplit={layout?.panes.some((pane) => pane.isMe && pane.isFocused)}
      onSplitPointerDown={splitProps.onPointerDown ? onSplitPointerDown : undefined}
      onNestPointerDown={onNestPointerDown}
      onNestKeyDown={onNestKeyDown}
      nestIsDragging={nestRow.isDragging}
      nestIsOver={nestRow.isOver}
      setNestRef={setNestRef}
    />
  );
});

/**
 * One thread on one line: title, then activity, PR and status-or-age. Status
 * stays in the row while section placement answers the larger question: whether
 * the user or the agent can act next.
 *
 * The row is a positioned container with a full-bleed anchor UNDER the
 * controls, the way bb's own thread row does it: a `<button>` inside an `<a>`
 * is invalid interactive nesting and breaks keyboard behaviour.
 */
const ThreadCardBody = memo(function ThreadCardBody({
  thread,
  isUnread,
  shelf,
  depth,
  parentId,
  childCount,
  expanded,
  guides,
  lastChild,
  statusThread,
  toggleThread,
  isActive,
  isNaming = false,
  canPark,
  isCompactViewport,
  command,
  drag,
  isOpenInSplit,
  isFocusedInSplit,
  onSplitPointerDown,
  onNestPointerDown,
  onNestKeyDown,
  nestIsDragging,
  nestIsOver,
  setNestRef,
  needsYou,
}: ThreadCardProps & {
  isOpenInSplit: boolean;
  isFocusedInSplit: boolean | undefined;
  onSplitPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  onNestPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onNestKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  nestIsDragging: boolean;
  nestIsOver: boolean;
  setNestRef: (node: HTMLDivElement | null) => void;
}) {
  const titleText = thread.displayTitle;
  const rename = useThreadRename(thread.id, titleText);
  const menuState = useRowMenuState(thread.id);

  const shortcut = useSidebarThreadShortcut(thread.id);
  // A Captain stays open (lib/long-lived), so its row offers no Snooze or
  // Settle at all; the right-click menu still lists them, disabled with why.
  const showActions = !isLongLivedThread(thread) && (shelf === "nextAction" || canPark);
  const unreadId = useId();
  const statusId = useId();
  const describedBy = useRowDescribedBy(statusId, unreadId, {
    thread: statusThread,
    isUnread,
    shortcut,
  });
  const presentation = threadCardPresentation({
    depth,
    childCount,
    isCompactViewport,
    isActive,
    isOpenInSplit,
    menuState,
    isEditing: rename.isEditing,
  });

  // The project lives in the group header above the row. The row leads with
  // the machine globe only when the thread runs elsewhere; a local title
  // starts straight after the disclosure column.
  const title = (
    <>
      <HostLead thread={thread} />
      <ThreadTitle
        editor={rename.editor}
        title={titleText}
        isNaming={isNaming}
        isActive={isActive}
        isUnread={isUnread && thread.isUnread}
        isChild={depth > 0}
        mobile={isCompactViewport}
      />
    </>
  );
  const metadata = <RowMetadata thread={thread} hidden={rename.isEditing} />;
  const swipeEnabled = isCompactViewport && !rename.isEditing && menuState !== "open";
  const threadIsUnread = thread.isUnread;
  const threadIsPinned = thread.pinnedAt !== null;
  const canArchive = !isLongLivedThread(thread);
  const leadingSwipeAction = useMemo<SwipeAction | null>(
    () =>
      swipeEnabled
        ? {
            id: "read",
            label: threadIsUnread ? "Read" : "Unread",
            ariaLabel: threadIsUnread ? "Mark read" : "Mark unread",
            icon: threadIsUnread ? "MailOpen" : "Mail",
            tone: "primary",
            onAction: () => command({ kind: "toggle-read", threadId: thread.id }),
          }
        : null,
    [swipeEnabled, threadIsUnread, command, thread.id],
  );
  const trailingSwipeActions = useMemo<readonly SwipeAction[]>(() => {
    if (!swipeEnabled) return [];
    const pinAction: SwipeAction = {
      id: "pin",
      label: threadIsPinned ? "Unpin" : "Pin",
      ariaLabel: threadIsPinned ? "Unpin" : "Pin",
      icon: threadIsPinned ? "PinOff" : "Pin",
      tone: "primary",
      onAction: () => command({ kind: "toggle-pin", threadId: thread.id }),
    };
    if (!canArchive) return [pinAction];
    return [
      pinAction,
      {
        id: "archive",
        label: "Archive",
        ariaLabel: "Archive",
        icon: "Archive",
        tone: "destructive",
        onAction: () => command({ kind: "settle", threadId: thread.id }),
      },
    ];
  }, [swipeEnabled, threadIsPinned, canArchive, command, thread.id]);

  return (
    <SwipeableThreadRow
      threadId={thread.id}
      enabled={swipeEnabled}
      leadingAction={leadingSwipeAction}
      trailingActions={trailingSwipeActions}
    >
      <div
        ref={setNestRef}
        {...{ [ROW_MENU_ATTRIBUTE]: thread.id }}
        data-sidebar-rename-row=""
        data-sidebar-thread-active={isActive ? "true" : undefined}
        data-sidebar-thread-focused={isFocusedInSplit}
        data-action-count={!isCompactViewport && showActions ? 2 : 0}
        data-dragging={nestIsDragging ? "true" : undefined}
        data-drop-target={nestIsOver ? "true" : undefined}
        {...presentation}
      >
        <ThreadHierarchy
          threadId={thread.id}
          title={titleText}
          depth={depth}
          childCount={childCount}
          expanded={expanded}
          guides={guides}
          lastChild={lastChild}
          mobile={isCompactViewport}
          toggleThread={toggleThread}
        />
        <ThreadRowLink
          shortcut={shortcut}
          threadId={thread.id}
          title={titleText}
          describedBy={describedBy}
          isActive={isActive}
          mobile={isCompactViewport}
          parentId={parentId}
          childCount={childCount}
          expanded={expanded}
          toggleThread={toggleThread}
          onSplitPointerDown={onSplitPointerDown}
          onNestPointerDown={onNestPointerDown}
          onNestKeyDown={onNestKeyDown}
          nestActive={drag?.source?.kind === "thread"}
          rename={rename}
          command={command}
        />
        {isUnread ? (
          <span id={unreadId} className="sr-only">
            {thread.isUnread ? "Unread response" : "Unread response in subthreads"}
          </span>
        ) : null}
        <div
          className={cn(
            "pointer-events-none relative flex items-center gap-1",
            isCompactViewport ? "h-10" : "gtd-summary h-8",
          )}
        >
          {isCompactViewport ? (
            <MobileThreadSummary
              title={title}
              metadata={metadata}
              thread={statusThread}
              isUnread={isUnread}
              shortcut={shortcut}
              activity={thread.activity}
              needsYou={needsYou}
              statusId={statusId}
            />
          ) : (
            <DesktopThreadSummary
              title={title}
              metadata={metadata}
              thread={statusThread}
              isUnread={isUnread}
              shortcut={shortcut}
              plan={rowActionPlan("active", thread.id, canPark, command)}
              showActions={showActions}
              canPark={canPark}
              activity={thread.activity}
              needsYou={needsYou}
              statusId={statusId}
            />
          )}
        </div>
      </div>
    </SwipeableThreadRow>
  );
});

/**
 * Other plugins' row badges, drawn on the title line between the title and
 * the row's signals. bb's badges take their own pointer events; a row with no
 * badges takes no space (app.css). Like bb's row, it hides while the row is
 * renamed.
 */
function RowMetadata({ thread, hidden }: { thread: PluginSidebarThread; hidden: boolean }) {
  if (hidden) return null;
  return (
    <span className="gtd-row-metadata relative flex max-w-[45%] shrink-0 overflow-hidden">
      <ThreadRowMetadata thread={thread} />
    </span>
  );
}

function threadCardPresentation({
  depth,
  childCount,
  isCompactViewport,
  isActive,
  isOpenInSplit,
  menuState,
  isEditing,
}: Pick<ThreadCardProps, "depth" | "childCount" | "isCompactViewport" | "isActive"> & {
  isOpenInSplit: boolean;
  menuState: RowMenuState;
  isEditing: boolean;
}) {
  return {
    style: {
      "--gtd-depth": depth,
      ...(isCompactViewport ? { paddingLeft: compactRowPaddingLeft(depth, childCount) } : {}),
    } as CSSProperties,
    className: cn(
      "group/card relative rounded-xl px-2",
      !isCompactViewport && "gtd-thread-row",
      touchRowClass(isCompactViewport, isEditing),
      LIST_HOVER_TRANSITION,
      isCompactViewport ? "min-h-10 py-0" : "rounded-md",
      isActive ? "bg-state-active" : "hover:bg-sidebar-accent",
      !isActive && isOpenInSplit && "bg-sidebar-accent/30",
      ...rowMenuFill(menuState, isActive, isCompactViewport),
    ),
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
 * How the list's menu shows on a row, shared by cards and slim rows. A held
 * row and the row a desktop menu is open for take the hover fill, so the
 * menu's subject stays marked once the pointer is on the menu. The touch
 * sheet draws a lifted copy of its row, so the row itself steps out.
 */
export function rowMenuFill(
  menuState: RowMenuState,
  isActive: boolean,
  isCompactViewport: boolean,
): (string | false)[] {
  return [
    menuState !== null && !isActive && "bg-sidebar-accent",
    menuState === "open" && isCompactViewport && "opacity-0",
  ];
}

/**
 * A compact-viewport row's left padding, shared by cards and slim rows so a
 * family keeps its columns when it moves between shelves.
 *
 * The disclosure and tree guides move by --gtd-group-indent, so the content
 * adds it too or the chevron lands on the title. Leaf rows have no disclosure
 * slot and take --gtd-leaf-group-indent instead, which lines their titles up
 * with the group header's name. Ungrouped rows resolve both variables to 0.
 */
export function compactRowPaddingLeft(depth: number, childCount: number): string {
  return depth > 0 || childCount > 0
    ? `calc(${MOBILE_DISCLOSURE_WIDTH + 8 + depth * DEPTH_STEP}px + var(--gtd-group-indent, 0px))`
    : "calc(24px + var(--gtd-leaf-group-indent, 0px))";
}

function ThreadTitle({
  editor,
  title,
  isNaming,
  isActive,
  isUnread,
  isChild,
  mobile,
}: {
  /** The in-place rename editor, drawn instead of the title while open. */
  editor: ReactNode;
  title: string;
  isNaming: boolean;
  isActive: boolean;
  isUnread: boolean;
  isChild: boolean;
  mobile: boolean;
}) {
  // A read child sits at the slim-row tone so it reads as secondary to its
  // parent; unread children keep full color and weight so attention pops.
  const muted = isChild && !isActive && !isUnread;
  // The editor takes the title's own classes, so a rename keeps its size,
  // weight and tone in every row state.
  const typography = cn(
    "gtd-thread-title min-w-0 flex-1",
    mobile && "gtd-mobile-title",
    isActive
      ? "text-sidebar-accent-foreground"
      : muted
        ? mobile
          ? "text-muted-foreground"
          : "text-muted-foreground/70"
        : "text-sidebar-foreground",
    isUnread && "font-medium",
  );
  if (editor !== null) {
    return <span className={cn(typography, "pointer-events-auto relative z-10")}>{editor}</span>;
  }
  return (
    <span
      data-gtd-naming={isNaming || undefined}
      aria-busy={isNaming || undefined}
      className={cn(typography, isNaming && NAMING_TITLE_CLASS)}
    >
      <FadingText text={title} />
    </span>
  );
}

/**
 * The compact viewport's row: the line a desktop row draws, minus the hover
 * affordances a touch screen cannot reach. The long-press menu stands in for
 * the trailing actions.
 */
function MobileThreadSummary({
  title,
  metadata,
  thread,
  isUnread,
  shortcut,
  activity,
  needsYou,
  statusId,
}: {
  title: ReactNode;
  /** Other plugins' row badges, drawn after the title. */
  metadata: ReactNode;
  thread: PluginSidebarThread;
  isUnread: boolean;
  shortcut: PluginSidebarThreadShortcut | null;
  activity: PluginSidebarThread["activity"];
  needsYou: number;
  /** The slot's id, which the row's link names as its description. */
  statusId: string;
}) {
  return (
    <>
      {title}
      {metadata}
      <span className="gtd-rest-signals flex shrink-0 items-center gap-1">
        <NeedsYouCount count={needsYou} />
        <ActivityCounts activity={activity} isCompactViewport />
        <span id={statusId} className={STATUS_SLOT_CLASS}>
          <StatusOrTime thread={thread} isUnread={isUnread} shortcut={shortcut} isCompactViewport />
        </span>
      </span>
    </>
  );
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

function ThreadRowLink({
  describedBy,
  shortcut,
  threadId,
  title,
  isActive,
  mobile,
  parentId,
  childCount,
  expanded,
  toggleThread,
  onSplitPointerDown,
  onNestPointerDown,
  onNestKeyDown,
  nestActive,
  rename,
  command,
}: {
  /** The status slot's id, then the unread note's where it adds anything. */
  describedBy: string;
  shortcut: PluginSidebarThreadShortcut | null;
  threadId: string;
  title: string;
  isActive: boolean;
  mobile: boolean;
  parentId: string | null;
  childCount: number;
  expanded: boolean;
  toggleThread: (threadId: string) => void;
  onSplitPointerDown?: (event: PointerEvent<HTMLElement>) => void;
  /** dnd-kit's activators for the nest drag; no-ops where drags are off. */
  onNestPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onNestKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  /** A nest drag is live somewhere in the list. */
  nestActive: boolean;
  rename: ThreadRename;
  command: DispatchRowCommand;
}) {
  return (
    /* oxlint-disable-next-line jsx-a11y/anchor-is-valid -- must stay an
       anchor: the shortcut-target contract below and modifier-click
       split-open both depend on it. A button breaks each. */
    <a
      // Both attributes, or bb's nine thread shortcuts stop finding rows.
      data-sidebar-thread-shortcut-target=""
      data-sidebar-thread-id={threadId}
      data-sidebar-rename-anchor=""
      href="#"
      aria-label={title}
      aria-describedby={describedBy}
      aria-keyshortcuts={shortcut?.ariaKeyshortcuts}
      aria-current={isActive ? "page" : undefined}
      onKeyDown={(event) => {
        // Shift+F10 or the Menu key opens the right-click menu, which macOS
        // never does natively. Touch has no such menu, and a live drag owns
        // the keys until it drops.
        if (!mobile && !nestActive && openMenuFromKeyboard(event)) return;
        // Space picks the row up (see use-nest-drag); while a drag is live
        // the arrows move the pick, not the fold.
        onNestKeyDown(event);
        if (nestActive) return;
        const tree =
          event.currentTarget.closest("[data-sidebar-thread-tree]") ??
          // A family's own list holds only its children, not their parent.
          event.currentTarget.closest("ul:not([data-gtd-family])");
        const rows = Array.from(
          tree?.querySelectorAll<HTMLAnchorElement>("[data-sidebar-thread-id]") ?? [],
        );
        let focusId: string | null = null;
        if (event.key === "ArrowRight" && childCount > 0) {
          event.preventDefault();
          if (!expanded) toggleThread(threadId);
          else {
            focusId = rows[rows.indexOf(event.currentTarget) + 1]?.dataset.sidebarThreadId ?? null;
          }
        } else if (event.key === "ArrowLeft") {
          event.preventDefault();
          if (expanded) toggleThread(threadId);
          else focusId = parentId;
        }
        if (focusId) rows.find((row) => row.dataset.sidebarThreadId === focusId)?.focus();
      }}
      onPointerDown={(event) => {
        // Both gestures start here; the destination decides which one lands.
        onNestPointerDown(event);
        onSplitPointerDown?.(event);
      }}
      onDoubleClick={rename.onDoubleClick}
      onClick={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        if (rename.isEditing) return;
        command({ kind: "open", threadId: threadId, split: event.metaKey || event.ctrlKey });
      }}
      className={cn("absolute inset-0 cursor-pointer", mobile ? "rounded-xl" : "rounded-md")}
    />
  );
}

function DesktopThreadSummary({
  title,
  metadata,
  thread,
  isUnread,
  shortcut,
  plan,
  showActions,
  canPark,
  activity,
  needsYou,
  statusId,
}: {
  title: ReactNode;
  /** Other plugins' row badges, drawn after the title. */
  metadata: ReactNode;
  thread: PluginSidebarThread;
  isUnread: boolean;
  shortcut: PluginSidebarThreadShortcut | null;
  plan: ThreadActionPlan;
  showActions: boolean;
  canPark: boolean;
  activity: PluginSidebarThread["activity"];
  needsYou: number;
  /** The slot's id, which the row's link names as its description. */
  statusId: string;
}) {
  const snoozeAction = findThreadAction(plan, "snooze-tomorrow");
  const settleAction = findThreadAction(plan, "settle");
  return (
    <>
      {title}
      {metadata}
      <span className="gtd-rest-signals flex shrink-0 items-center gap-1">
        <NeedsYouCount count={needsYou} />
        <ActivityCounts activity={activity} isCompactViewport={false} />
        <span id={statusId} className={STATUS_SLOT_CLASS}>
          <StatusOrTime thread={thread} isUnread={isUnread} shortcut={shortcut} />
        </span>
      </span>
      {showActions ? (
        <span className="gtd-trailing-actions">
          <ParkButton
            label={SNOOZE_TOMORROW_LABEL}
            icon="Clock"
            disabled={!canPark}
            disabledHint={IDLE_SNOOZE_HINT}
            onActivate={() => snoozeAction?.execute()}
          />
          {settleAction ? (
            <ParkButton
              label={settleAction.label}
              icon={settleAction.icon}
              onActivate={settleAction.execute}
            />
          ) : null}
        </span>
      ) : null}
    </>
  );
}

const IDLE_SNOOZE_HINT = "Snooze is available when this thread is idle";

function ParkButton({
  label,
  icon,
  onActivate,
  disabled = false,
  disabledHint,
}: {
  label: string;
  icon: IconName;
  onActivate: () => void;
  disabled?: boolean;
  /** The tooltip while disabled: why the move is unavailable. */
  disabledHint?: string;
}) {
  // aria-disabled, not `disabled`: a disabled button takes no pointer or
  // focus, so its hint could never say why it is unavailable.
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-disabled={disabled || undefined}
          onPointerDown={(event) => {
            if (event.button > 0) return;
            event.preventDefault();
            event.stopPropagation();
            if (!disabled) onActivate();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (!disabled && event.detail === 0) onActivate();
          }}
          className="flex size-6 items-center justify-center rounded text-muted-foreground hover:text-foreground aria-disabled:cursor-default aria-disabled:opacity-35 aria-disabled:hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <Icon name={icon} className="size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent>
        {disabled && disabledHint !== undefined ? disabledHint : label}
      </TooltipContent>
    </Tooltip>
  );
}

function ActivityCounts({
  activity,
  isCompactViewport,
}: {
  activity: PluginSidebarThread["activity"];
  isCompactViewport: boolean;
}) {
  return (
    <>
      {activity.workflows > 0 ? (
        <ActivityCount
          label="workflows"
          count={activity.workflows}
          isCompactViewport={isCompactViewport}
        />
      ) : null}
      {activity.backgroundAgents > 0 ? (
        <ActivityCount
          label="background agents"
          count={activity.backgroundAgents}
          isCompactViewport={isCompactViewport}
        />
      ) : null}
    </>
  );
}

/**
 * A Captain's Needs you count: the items its banner holds, in the attention
 * color the project header uses for its own needs-you count. Nothing at 0.
 */
export function NeedsYouCount({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span
      data-gtd-needs-you={count}
      aria-label={`${count} ${count === 1 ? "needs" : "need"} you`}
      className="shrink-0 rounded bg-muted px-1 font-mono text-2xs text-attention"
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

function ActivityCount({
  label,
  count,
  isCompactViewport,
}: {
  label: string;
  count: number;
  isCompactViewport: boolean;
}) {
  return (
    <span
      aria-label={`${count} ${label}`}
      className={cn(
        "shrink-0 rounded bg-muted px-1 font-mono text-2xs",
        isCompactViewport ? "text-muted-foreground" : "text-muted-foreground/70",
      )}
    >
      {count}
    </span>
  );
}
