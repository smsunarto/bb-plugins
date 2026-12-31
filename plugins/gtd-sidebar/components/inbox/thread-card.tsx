import { SELECTED_TEXT } from "../../hooks/use-thread-selection";
import {
  memo,
  useCallback,
  useContext,
  useMemo,
  useRef,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import {
  experimental_ThreadRowMetadata as ThreadRowMetadata,
  type PluginSidebarThread,
  type PluginSidebarThreadShortcut,
} from "@get-bb/plugin-sdk/app";
import { Icon, type IconName } from "../hugeicon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { cn } from "@bb-plugins/ui/utils";
import { Shimmer } from "../shimmer";
import { SwipeableThreadRow, type SwipeAction } from "./swipe-row";
import {
  findThreadAction,
  rowActionPlan,
  SNOOZE_TOMORROW_LABEL,
  type ActiveThreadShelf,
  type DispatchRowCommand,
  type ThreadActionPlan,
} from "./thread-actions";
import { STATUS_SLOT_CLASS, StatusOrTime } from "./status-slot";
import { ModelLogo } from "./model-logo";
import { HostLead, ThreadTitleText } from "./thread-details";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import { useDragBatchSelected, useStartDragBatch } from "../../hooks/use-drag-batch-action";
import { useNestRow, type SidebarDragApi } from "../../hooks/use-nest-drag";
import type { DragBatchActionKind } from "../../lib/drag-batch-action";
import { blockedLine } from "../../lib/blocked-line";
import { heldLine, heldReason } from "../../lib/held";
import { hasUnreadReply } from "../../lib/inbox-tree";
import { isLongLivedThread } from "../../lib/long-lived";
import {
  FamilyColumns,
  ShelvedRows,
  ThreadRowFrame,
  threadRowBaseClass,
  useThreadRowState,
  useThreadSplit,
} from "./thread-row-frame";
import { useSettleWait } from "./pending-archives";

export {
  ThreadHierarchy,
  compactRowPaddingLeft,
  rowMenuFill,
  touchRowClass,
} from "./thread-row-frame";

interface ThreadCardProps {
  /** The machine the row marks when it is not the main one; null for a Captain. */
  host: PluginSidebarThread["host"];
  thread: PluginSidebarThread;
  /** The bb harness thread's model; see model-logo.tsx. */
  model?: string | null | undefined;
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
  /** False while the thread is working or blocked on the user. */
  canPark: boolean;
  isCompactViewport: boolean;
  command: DispatchRowCommand;
  /** Sidebar drag state; absent on compact viewports, where there is no drag. */
  drag?: SidebarDragApi;
  /** Whether the row being dragged may drop here, per the tree's cycle guard. */
  dropAllowed: boolean;
  /** Items in this Captain's Needs you banner, undefined until read; 0 for every other thread. */
  needsYou: number | undefined;
  /** Why the thread marked itself blocked, on whichever shelf it is. */
  blockedReason: string | undefined;
}

export const ThreadCard = memo(function ThreadCard(props: ThreadCardProps) {
  const { layout, onSplitPointerDown } = useThreadSplit(props.thread.id);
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
      onSplitPointerDown={onSplitPointerDown}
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
 */
const ThreadCardBody = memo(function ThreadCardBody({
  host,
  thread,
  model,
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
  blockedReason,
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
  const rowState = useThreadRowState(thread, statusThread, isUnread, blockedReason);
  const settleWait = useSettleWait(thread.id);
  const batchSelected = useDragBatchSelected(thread.id);
  const { title: titleText, rename, menuState, shortcut, statusId } = rowState;
  // A Captain stays open (lib/long-lived), so its row offers no Snooze or
  // Settle at all; the right-click menu still lists them, disabled with why.
  const showActions =
    !isLongLivedThread(thread) && (shelf === "nextAction" || shelf === "blocked" || canPark);
  const held = heldReason(statusThread);
  const notes = [
    held === undefined ? [] : heldLine(held),
    blockedReason === undefined ? [] : blockedLine(blockedReason),
  ].flat();
  const rowClassName = cn(
    "group/card",
    threadRowBaseClass({
      isCompactViewport,
      isActive,
      menuState,
      isEditing: rename.isEditing,
    }),
    isCompactViewport ? "min-h-11 py-0" : "rounded-lg",
    !isActive && isOpenInSplit && "bg-sidebar-accent/30",
  );

  const title = (
    <>
      <HostLead host={host} />
      <ThreadTitle
        editor={rename.editor}
        title={titleText}
        note={notes.join("\n") || undefined}
        isActive={isActive}
        isUnread={isUnread && hasUnreadReply(thread)}
        isChild={depth > 0}
        mobile={isCompactViewport}
      />
    </>
  );
  const metadata = (
    <>
      <ModelLogo thread={thread} model={model} />
      <RowMetadata thread={thread} hidden={rename.isEditing} />
    </>
  );
  // A placeholder names no thread, so a swipe on it must not settle one.
  const isWaiting = useContext(FamilyColumns) === "waiting";
  const swipeDisabled = rename.isEditing || menuState === "open" || isWaiting;
  const threadIsUnread = thread.isUnread;
  const threadIsPinned = thread.pinnedAt !== null;
  const canArchive = canSwipeArchive(thread, settleWait);
  const swipeActions = useMemo<readonly SwipeAction[]>(() => {
    if (!isCompactViewport) return [];
    const pinAction: SwipeAction = {
      id: "pin",
      label: threadIsPinned ? "Unpin" : "Pin",
      ariaLabel: threadIsPinned ? "Unpin" : "Pin",
      icon: threadIsPinned ? "PinOff" : "Pin",
      tone: "primary",
      onAction: () => command({ kind: "toggle-pin", threadId: thread.id }),
    };
    const readAction: SwipeAction = {
      id: "read",
      label: threadIsUnread ? "Read" : "Unread",
      ariaLabel: threadIsUnread ? "Mark read" : "Mark unread",
      icon: threadIsUnread ? "MailOpen" : "Mail",
      tone: "info",
      onAction: () => command({ kind: "toggle-read", threadId: thread.id }),
    };
    if (!canArchive) return [pinAction, readAction];
    return [
      {
        id: "archive",
        label: "Archive",
        ariaLabel: "Archive",
        icon: "Archive",
        tone: "destructive",
        onAction: () => command({ kind: "settle", threadId: thread.id }),
      },
      pinAction,
      readAction,
    ];
  }, [isCompactViewport, threadIsUnread, threadIsPinned, canArchive, command, thread.id]);

  const row = (
    <ThreadRowFrame
      thread={thread}
      rowState={rowState}
      isUnread={isUnread}
      isActive={isActive}
      isCompactViewport={isCompactViewport}
      depth={depth}
      childCount={childCount}
      expanded={expanded}
      guides={guides}
      lastChild={lastChild}
      toggleThread={toggleThread}
      command={command}
      actionCount={!isCompactViewport && showActions ? 2 : 0}
      className={rowClassName}
      anchorClassName={isCompactViewport ? "rounded-xl" : "rounded-lg"}
      onSplitPointerDown={onSplitPointerDown}
      containerRef={setNestRef}
      containerProps={{
        "data-sidebar-thread-active": isActive ? "true" : undefined,
        "data-sidebar-thread-focused":
          isFocusedInSplit === undefined ? undefined : String(isFocusedInSplit),
        "data-dragging": nestIsDragging ? "true" : undefined,
        "data-drop-target": nestIsOver ? "true" : undefined,
        "data-gtd-batch-selected": batchSelected ?? undefined,
      }}
      treeNav={{
        parentId,
        childCount,
        expanded,
        toggleThread,
        onNestPointerDown,
        onNestKeyDown,
        nestActive: drag?.source?.kind === "thread",
      }}
    >
      <div
        className={cn(
          "pointer-events-none relative flex items-center gap-1",
          isCompactViewport ? "h-11" : "gtd-summary h-(--gtd-thread-row-height)",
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
            isBlocked={blockedReason !== undefined}
            statusId={statusId}
          />
        ) : (
          <DesktopThreadSummary
            threadId={thread.id}
            title={title}
            metadata={metadata}
            thread={statusThread}
            isUnread={isUnread}
            shortcut={shortcut}
            plan={rowActionPlan("active", thread.id, canPark, command, null, settleWait)}
            showActions={showActions}
            canPark={canPark}
            activity={thread.activity}
            needsYou={needsYou}
            isBlocked={blockedReason !== undefined}
            statusId={statusId}
          />
        )}
      </div>
    </ThreadRowFrame>
  );

  if (!isCompactViewport) return row;

  return (
    <SwipeableThreadRow threadId={thread.id} disabled={swipeDisabled} actions={swipeActions}>
      {row}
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

function ThreadTitle({
  editor,
  title,
  note,
  isActive,
  isUnread,
  isChild,
  mobile,
}: {
  /** The in-place rename editor, drawn instead of the title while open. */
  editor: ReactNode;
  title: string;
  /** What the tooltip says besides a cut title. */
  note: string | undefined;
  isActive: boolean;
  isUnread: boolean;
  isChild: boolean;
  mobile: boolean;
}) {
  // A read child sits at the slim-row tone so it reads as secondary to its
  // parent. An unread title is a step brighter as well as heavier, so unread
  // and read differ by more than a weight.
  // The user hid a shelved Captain, so its family's read titles step back again.
  const isShelved = useContext(ShelvedRows);
  // The editor takes the title's own classes, so a rename keeps its size,
  // weight and tone in every row state.
  const typography = cn(
    "gtd-thread-title min-w-0 flex-1",
    mobile && "gtd-mobile-title",
    isActive
      ? "text-sidebar-accent-foreground"
      : isUnread
        ? "text-foreground"
        : isShelved
          ? "text-subtle-foreground"
          : isChild
            ? "text-muted-foreground"
            : "text-sidebar-foreground",
    isUnread && "font-medium",
    SELECTED_TEXT,
  );
  if (editor !== null) {
    return <span className={cn(typography, "pointer-events-auto relative z-10")}>{editor}</span>;
  }
  return (
    <span className={typography}>
      <ThreadTitleText title={title} note={note} />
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
  isBlocked,
  statusId,
}: {
  title: ReactNode;
  /** Other plugins' row badges, drawn after the title. */
  metadata: ReactNode;
  thread: PluginSidebarThread;
  isUnread: boolean;
  shortcut: PluginSidebarThreadShortcut | null;
  activity: PluginSidebarThread["activity"];
  needsYou: number | undefined;
  isBlocked: boolean;
  /** The slot's id, which the row's link names as its description. */
  statusId: string;
}) {
  return (
    <>
      {title}
      {metadata}
      <span className="gtd-rest-signals flex shrink-0 items-center gap-1">
        <NeedsYouCount count={needsYou} />
        <ActivityCounts activity={activity} />
        <span id={statusId} className={STATUS_SLOT_CLASS}>
          <StatusOrTime
            thread={thread}
            isUnread={isUnread}
            shortcut={shortcut}
            isBlocked={isBlocked}
            isCompactViewport
          />
        </span>
      </span>
    </>
  );
}

function DesktopThreadSummary({
  threadId,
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
  isBlocked,
  statusId,
}: {
  threadId: string;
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
  needsYou: number | undefined;
  isBlocked: boolean;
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
        <ActivityCounts activity={activity} />
        <span id={statusId} className={STATUS_SLOT_CLASS}>
          <StatusOrTime
            thread={thread}
            isUnread={isUnread}
            shortcut={shortcut}
            isBlocked={isBlocked}
          />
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
              disabled={settleAction.disabledReason !== undefined}
              disabledHint={settleAction.disabledReason}
              onActivate={settleAction.execute}
              dragBatch={{ kind: "settle", threadId }}
            />
          ) : null}
        </span>
      ) : null}
    </>
  );
}

/** A long-lived thread, or one whose settle is waiting on bb, offers no swipe to Archive. */
function canSwipeArchive(thread: PluginSidebarThread, settleWait: string | null): boolean {
  return !isLongLivedThread(thread) && settleWait === null;
}

const IDLE_SNOOZE_HINT = "Snooze is available when this thread is idle";

function ParkButton({
  label,
  icon,
  onActivate,
  disabled = false,
  disabledHint,
  dragBatch,
}: {
  label: string;
  icon: IconName;
  onActivate: () => void;
  disabled?: boolean;
  /** The tooltip while disabled: why the move is unavailable. */
  disabledHint?: string;
  /** When set, pressing starts a contiguous drag-select gesture and commits on release. */
  dragBatch?: { kind: DragBatchActionKind; threadId: string };
}) {
  const startDragBatch = useStartDragBatch();
  const pointerHandled = useRef(false);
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
            if (disabled) return;
            if (dragBatch && startDragBatch?.(dragBatch.kind, dragBatch.threadId, event)) {
              pointerHandled.current = true;
              return;
            }
            pointerHandled.current = true;
            onActivate();
          }}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            if (pointerHandled.current) {
              pointerHandled.current = false;
              return;
            }
            if (!disabled) onActivate();
          }}
          className="flex size-6 items-center justify-center rounded text-muted-foreground hover:text-foreground aria-disabled:cursor-default aria-disabled:opacity-35 aria-disabled:hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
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

function ActivityCounts({ activity }: { activity: PluginSidebarThread["activity"] }) {
  return (
    <>
      {activity.workflows > 0 ? (
        <ActivityCount label="workflows" count={activity.workflows} />
      ) : null}
      {activity.backgroundAgents > 0 ? (
        <ActivityCount label="background agents" count={activity.backgroundAgents} />
      ) : null}
    </>
  );
}

/**
 * A Captain's Needs you count: the items its banner holds, in the attention
 * color the project header uses for its own needs-you count. Nothing at 0.
 */
export function NeedsYouCount({ count }: { count: number | undefined }) {
  if (count === undefined) return <Shimmer className="h-4 w-5" />;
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

function ActivityCount({ label, count }: { label: string; count: number }) {
  return (
    <span
      aria-label={`${count} ${label}`}
      className="shrink-0 rounded bg-muted px-1 font-mono text-2xs text-muted-foreground"
    >
      {count}
    </span>
  );
}
