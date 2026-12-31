import { memo, useRef, type PointerEvent, type ReactNode } from "react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { Icon } from "../hugeicon";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { cn } from "@bb-plugins/ui/utils";
import {
  findThreadAction,
  rowActionPlan,
  type DispatchRowCommand,
  type ParkedShelf,
  type ThreadAction,
} from "./thread-actions";
import { SELECTED_TEXT } from "../../hooks/use-thread-selection";
import { STATUS_SLOT_CLASS, ShortcutPill, StatusOrTime } from "./status-slot";
import { HostLead, ThreadTitleText } from "./thread-details";
import { ModelLogo } from "./model-logo";
import { snoozeWakeLabel } from "../../lib/lifecycle";
import { useDragBatchSelected, useStartDragBatch } from "../../hooks/use-drag-batch-action";
import { useMinuteClock } from "../../hooks/use-minute-clock";
import type { DragBatchActionKind } from "../../lib/drag-batch-action";
import {
  ThreadRowFrame,
  threadRowBaseClass,
  useThreadRowState,
  useThreadSplit,
} from "./thread-row-frame";
import { useSettleWait } from "./pending-archives";

interface SlimRowProps {
  /** The machine the row marks when it is not the main one; null for a Captain. */
  host: PluginSidebarThread["host"];
  thread: PluginSidebarThread;
  /** The bb harness thread's model; see model-logo.tsx. */
  model?: string | null | undefined;
  isUnread: boolean;
  isActive: boolean;
  shelf: ParkedShelf;
  wakeAt: number | null;
  isCompactViewport: boolean;
  command: DispatchRowCommand;
  depth: number;
  childCount: number;
  expanded: boolean;
  guides: string;
  lastChild: boolean;
  toggleThread: (threadId: string) => void;
}

export const SlimRow = memo(function SlimRow(props: SlimRowProps) {
  const { onSplitPointerDown } = useThreadSplit(props.thread.id);
  return <SlimRowBody {...props} onSplitPointerDown={onSplitPointerDown} />;
});

/**
 * A parked thread: a muted line whose one action restores it.
 *
 * Same structure as the card — a full-bleed anchor under the restore button,
 * because a `<button>` inside an `<a>` is invalid interactive nesting.
 */
const SlimRowBody = memo(function SlimRowBody({
  host,
  thread,
  model,
  isUnread,
  isActive,
  shelf,
  wakeAt,
  isCompactViewport,
  command,
  depth,
  childCount,
  expanded,
  guides,
  lastChild,
  toggleThread,
  onSplitPointerDown,
}: SlimRowProps & {
  onSplitPointerDown?: (event: PointerEvent<HTMLElement>) => void;
}) {
  const baseRowState = useThreadRowState(thread, thread, isUnread);
  const settleWait = useSettleWait(thread.id);
  const batchSelected = useDragBatchSelected(thread.id);
  const { title, rename, menuState, shortcut, statusId, unreadId } = baseRowState;
  // A snoozed row keeps its wake time in the slot even while unread, so the
  // title carries the unread signal and the link names both.
  const showsWake = shelf === "snoozed" && wakeAt !== null && shortcut === null;
  const rowState =
    showsWake && isUnread
      ? { ...baseRowState, describedBy: `${statusId} ${unreadId}` }
      : baseRowState;
  const restoreAction = findThreadAction(
    rowActionPlan(shelf, thread.id, false, command, null, settleWait),
    shelf === "snoozed" ? "wake-now" : "unsettle",
  );
  const rowClassName = cn(
    // Parked titles match the active shelves' 13px on desktop.
    "group/slim flex items-center gap-1",
    isCompactViewport ? "text-xs" : "text-[13px]",
    threadRowBaseClass({
      isCompactViewport,
      isActive,
      menuState,
      isEditing: rename.isEditing,
    }),
    !isCompactViewport && "gtd-parked-row",
    isCompactViewport ? "h-11" : "h-(--gtd-thread-row-height) rounded-lg",
  );
  const titleClassName = cn(
    "text-muted-foreground",
    isUnread && "font-medium text-sidebar-foreground",
    isActive && "text-foreground",
    SELECTED_TEXT,
  );
  const status = shortcut ? (
    <ShortcutPill shortcut={shortcut} />
  ) : (
    <SlimRowStatusLabel
      thread={thread}
      isUnread={isUnread}
      shelf={shelf}
      wakeAt={wakeAt}
      isCompactViewport={isCompactViewport}
    />
  );

  return (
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
      actionCount={isCompactViewport ? 0 : 1}
      className={rowClassName}
      anchorClassName={isCompactViewport ? undefined : "rounded-lg"}
      onSplitPointerDown={onSplitPointerDown}
      containerProps={{
        "data-gtd-batch-selected": batchSelected ?? undefined,
      }}
    >
      <HostLead host={host} />
      {rename.isEditing ? (
        // The title's classes, but above the row's link, so it takes clicks.
        <span
          className={cn(
            "relative z-10 min-w-0 flex-1",
            titleClassName,
            "group-hover/slim:text-foreground",
          )}
        >
          {rename.editor}
        </span>
      ) : (
        // No clip here: the chip reaches just above a 16px line. The text and
        // the scope cut themselves.
        <span
          className={cn(
            "pointer-events-none relative min-w-0 flex-1",
            titleClassName,
            "group-hover/slim:text-foreground",
          )}
        >
          <ThreadTitleText title={title} />
        </span>
      )}
      <ModelLogo thread={thread} model={model} />
      <SlimRowStatus
        threadId={thread.id}
        shelf={shelf}
        statusId={statusId}
        status={status}
        restoreAction={restoreAction}
        isCompactViewport={isCompactViewport}
      />
    </ThreadRowFrame>
  );
});

function SlimRowStatusLabel({
  thread,
  isUnread,
  shelf,
  wakeAt,
  isCompactViewport,
}: {
  thread: PluginSidebarThread;
  isUnread: boolean;
  shelf: ParkedShelf;
  wakeAt: number | null;
  isCompactViewport: boolean;
}) {
  const now = useMinuteClock();
  // When the thread comes back outranks the unread dot: the bolder title
  // already says it is unread.
  if (shelf === "snoozed" && wakeAt !== null) return snoozeWakeLabel(wakeAt, now);
  return <StatusOrTime thread={thread} isUnread={isUnread} isCompactViewport={isCompactViewport} />;
}

function SlimRowStatus({
  threadId,
  shelf,
  statusId,
  status,
  restoreAction,
  isCompactViewport,
}: {
  threadId: string;
  shelf: ParkedShelf;
  /** The status's id, which the row's link names as its description. */
  statusId: string;
  status: ReactNode;
  restoreAction: ThreadAction | undefined;
  isCompactViewport: boolean;
}) {
  // Archived rows come back one at a time: a run dragged across them could
  // reach rows the list has not drawn.
  const dragKind = shelf === "archived" ? null : shelf === "snoozed" ? "wake" : "unsettle";
  return (
    <>
      <span
        className={cn(
          "gtd-slim-status-slot",
          STATUS_SLOT_CLASS,
          "pointer-events-none relative tabular-nums text-2xs text-muted-foreground",
          SELECTED_TEXT,
        )}
      >
        <span
          id={statusId}
          className={cn(
            "gtd-slim-status flex items-center",
            !isCompactViewport && "group-hover/slim:opacity-0",
          )}
        >
          {status}
        </span>
        {!isCompactViewport && restoreAction !== undefined ? (
          <RestoreButton
            threadId={threadId}
            dragKind={dragKind}
            action={restoreAction}
            isCompactViewport={false}
          />
        ) : null}
      </span>
      {isCompactViewport && restoreAction !== undefined ? (
        <RestoreButton
          threadId={threadId}
          dragKind={dragKind}
          action={restoreAction}
          isCompactViewport
        />
      ) : null}
    </>
  );
}

function RestoreButton({
  threadId,
  dragKind,
  action,
  isCompactViewport,
}: {
  threadId: string;
  dragKind: DragBatchActionKind | null;
  action: ThreadAction;
  isCompactViewport: boolean;
}) {
  const isCoarsePointer = usePointerCoarse();
  const startDragBatch = useStartDragBatch();
  const pointerHandled = useRef(false);
  const waiting = action.disabledReason !== undefined;
  // aria-disabled, not `disabled`: the button keeps its focus and tooltip,
  // which says why it waits.
  const button = (
    <button
      type="button"
      aria-label={action.label}
      aria-disabled={waiting || undefined}
      onPointerDown={(event) => {
        event.stopPropagation();
        if (isCompactViewport || waiting || event.button > 0) return;
        if (dragKind !== null && startDragBatch?.(dragKind, threadId, event)) {
          pointerHandled.current = true;
        }
      }}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (pointerHandled.current) {
          pointerHandled.current = false;
          return;
        }
        if (!waiting) action.execute();
      }}
      className={cn(
        "pointer-events-auto rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring aria-disabled:cursor-default aria-disabled:hover:text-muted-foreground",
        // A waiting button dims where it shows: always on a phone, on hover
        // or focus on a desktop row, where it otherwise stays hidden.
        isCompactViewport
          ? "relative z-[1] flex size-11 shrink-0 items-center justify-center hover:bg-sidebar-accent aria-disabled:opacity-35"
          : "gtd-restore-button absolute -right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center opacity-0 focus-visible:opacity-100 group-hover/slim:opacity-100 focus-visible:aria-disabled:opacity-35 group-hover/slim:aria-disabled:opacity-35",
      )}
    >
      <Icon name={action.icon} className={isCompactViewport ? "size-4" : "size-3.5"} />
    </button>
  );
  // On coarse touch screens, omit the hover-only tooltip; fine pointers keep it.
  if (isCompactViewport && isCoarsePointer) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent>{action.disabledReason ?? action.label}</TooltipContent>
    </Tooltip>
  );
}
