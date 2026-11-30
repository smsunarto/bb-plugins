import { memo, type PointerEvent, type ReactNode } from "react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { Icon } from "../hugeicon";
import { usePointerCoarse } from "../ui/hooks/use-pointer-coarse";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { cn } from "@bb-plugins/ui/utils";
import {
  findThreadAction,
  rowActionPlan,
  type DispatchRowCommand,
  type ThreadAction,
} from "./thread-actions";
import { STATUS_SLOT_CLASS, ShortcutPill, StatusOrTime } from "./status-slot";
import { FadingText, HostLead, NAMING_TITLE_CLASS } from "./thread-details";
import { snoozeWakeLabel } from "../../lib/lifecycle";
import { useMinuteClock } from "../../hooks/use-minute-clock";
import {
  ThreadRowFrame,
  threadRowBaseClass,
  useThreadRowState,
  useThreadSplit,
} from "./thread-row-frame";

interface SlimRowProps {
  thread: PluginSidebarThread;
  isUnread: boolean;
  isActive: boolean;
  isNaming?: boolean;
  shelf: "snoozed" | "settled";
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
  thread,
  isUnread,
  isActive,
  isNaming = false,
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
  const rowState = useThreadRowState(thread, thread, isUnread);
  const { title, rename, menuState, shortcut, statusId } = rowState;
  const restoreAction = findThreadAction(
    rowActionPlan(shelf, thread.id, false, command),
    shelf === "snoozed" ? "wake-now" : "unsettle",
  );
  const rowClassName = cn(
    "group/slim flex items-center gap-1 text-xs",
    threadRowBaseClass({
      isCompactViewport,
      isActive,
      menuState,
      isEditing: rename.isEditing,
    }),
    !isCompactViewport && "gtd-parked-row",
    isCompactViewport ? "h-11" : "h-8 rounded-md",
  );
  const titleClassName = cn(
    isCompactViewport ? "text-muted-foreground" : "text-muted-foreground/70",
    isActive && "text-foreground",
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
      onSplitPointerDown={onSplitPointerDown}
    >
      <HostLead thread={thread} />
      {rename.isEditing ? (
        // The title's classes minus the click-through and the clip, which
        // would hide the editor's error below the row.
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
        <span
          data-gtd-naming={isNaming || undefined}
          aria-busy={isNaming || undefined}
          className={cn(
            "pointer-events-none relative min-w-0 flex-1 truncate",
            isNaming && NAMING_TITLE_CLASS,
            titleClassName,
            "group-hover/slim:text-foreground",
          )}
        >
          {isCompactViewport ? title : <FadingText text={title} />}
        </span>
      )}
      <SlimRowStatus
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
  shelf: "snoozed" | "settled";
  wakeAt: number | null;
  isCompactViewport: boolean;
}) {
  const now = useMinuteClock();
  if (isUnread)
    return <StatusOrTime thread={thread} isUnread isCompactViewport={isCompactViewport} />;
  return shelf === "snoozed" && wakeAt !== null ? (
    snoozeWakeLabel(wakeAt, now)
  ) : (
    <StatusOrTime thread={thread} isCompactViewport={isCompactViewport} />
  );
}

function SlimRowStatus({
  statusId,
  status,
  restoreAction,
  isCompactViewport,
}: {
  /** The status's id, which the row's link names as its description. */
  statusId: string;
  status: ReactNode;
  restoreAction: ThreadAction | undefined;
  isCompactViewport: boolean;
}) {
  return (
    <>
      <span
        className={cn(
          "gtd-slim-status-slot",
          STATUS_SLOT_CLASS,
          "pointer-events-none relative tabular-nums text-2xs",
          isCompactViewport ? "text-muted-foreground" : "text-muted-foreground/60",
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
          <RestoreButton action={restoreAction} isCompactViewport={false} />
        ) : null}
      </span>
      {isCompactViewport && restoreAction !== undefined ? (
        <RestoreButton action={restoreAction} isCompactViewport />
      ) : null}
    </>
  );
}

function RestoreButton({
  action,
  isCompactViewport,
}: {
  action: ThreadAction;
  isCompactViewport: boolean;
}) {
  const isCoarsePointer = usePointerCoarse();
  const button = (
    <button
      type="button"
      aria-label={action.label}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        action.execute();
      }}
      className={cn(
        "pointer-events-auto rounded text-muted-foreground hover:text-foreground",
        isCompactViewport
          ? "relative z-[1] flex size-11 shrink-0 items-center justify-center hover:bg-sidebar-accent focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          : "gtd-restore-button absolute -right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center opacity-0 focus-visible:opacity-100 group-hover/slim:opacity-100",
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
      <TooltipContent>{action.label}</TooltipContent>
    </Tooltip>
  );
}
