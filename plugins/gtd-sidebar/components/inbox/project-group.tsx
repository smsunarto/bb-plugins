import { SlidingDisclosure } from "./sliding-disclosure";
import {
  forwardRef,
  useCallback,
  useId,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  ContextMenu,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@bb-plugins/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
} from "@bb-plugins/ui/dropdown-menu";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Tooltip, TooltipContent, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { Icon, type IconName } from "../hugeicon";
import { cn } from "@bb-plugins/ui/utils";
import { haptic } from "@bb-plugins/ui/lib/native-shell";
import { useIosLongPress } from "../../hooks/use-ios-long-press";
import { FadingText } from "./thread-details";
import { ShelvedRows, threadColumns } from "./thread-row-frame";
import { MenuSurface, openMenuFromKeyboard } from "./menu-surface";
import { useNestProjectHeader } from "../../hooks/use-nest-drag";
import { DRAG_KIND } from "../../lib/sidebar-drag";
import type { InboxShelf } from "../../lib/inbox-tree";
import type { HeaderMeasureProps } from "../../hooks/use-inbox-window";

/**
 * A project group wired into its shelf's sortable list: the header is the
 * drag handle and the whole group — folded or not — is the item that moves.
 * `data.kind` marks the payload "project", so the shared drag context's drop
 * resolver routes it to the reorder path and it can never read as a thread.
 */
export function SortableProjectGroup(props: ProjectGroupProps) {
  const sortable = useSortable({ id: props.projectId, data: { kind: DRAG_KIND.project } });
  return <ProjectGroup {...props} sortable={sortable} />;
}

/**
 * One project inside a shelf: a header naming the project, then its rows.
 *
 * Right-clicking the header (or pressing Shift+F10 / Menu) opens Move up /
 * Move down on fine pointers — including narrow desktop windows — while coarse
 * touch long-press opens the kit DropdownMenu bottom sheet.
 */
export function ProjectGroup({
  projectId,
  shelf,
  name,
  families,
  attention,
  expanded,
  onToggle,
  onNewThread,
  onMoveUp,
  onMoveDown,
  isCompactViewport,
  dropAllowed,
  sortable,
  measureRef,
  measureIndex,
  children,
}: ProjectGroupProps) {
  const drop = useNestProjectHeader(shelf, projectId, dropAllowed);
  const { setDropRef } = drop;
  const setHeaderRef = useCallback(
    (element: HTMLDivElement | null) => {
      setDropRef(element);
      measureRef(element);
    },
    [setDropRef, measureRef],
  );
  const isCoarsePointer = usePointerCoarse();
  const useTouchSheet = isCompactViewport && isCoarsePointer;
  const [touchSheetOpen, setTouchSheetOpen] = useState(false);
  const longPress = useIosLongPress<HTMLElement>(() => setTouchSheetOpen(true), {
    enabled: useTouchSheet,
    resolve: (element) => element.closest<HTMLElement>(".gtd-project-group-header"),
    mouse: false,
  });
  const hasReorderMenu = onMoveUp !== undefined || onMoveDown !== undefined;
  // Snoozed holds threads the user put away: its headers carry no attention
  // color and no quick New thread, which belongs on live work.
  const parked = shelf === "snoozed";
  const panelId = useId();

  const header = (
    <ProjectGroupHeader
      headerRef={setHeaderRef}
      panelId={panelId}
      measureIndex={measureIndex}
      name={name}
      families={families}
      attention={parked ? 0 : attention}
      expanded={expanded}
      isCompactViewport={isCompactViewport}
      useTouchSheet={useTouchSheet}
      isDropOver={drop.isOver}
      hasReorderMenu={hasReorderMenu}
      onToggle={onToggle}
      onNewThread={parked ? undefined : () => onNewThread(projectId)}
      onSortablePointerDown={(event) => sortable?.listeners?.onPointerDown?.(event)}
      longPressProps={longPress}
    />
  );

  return (
    <div
      ref={sortable?.setNodeRef}
      className="gtd-project-group"
      data-project-id={projectId}
      data-dragging={sortable?.isDragging || undefined}
      style={sortableStyle(sortable)}
    >
      {!useTouchSheet && hasReorderMenu ? (
        <ProjectGroupContextMenu name={name} onMoveUp={onMoveUp} onMoveDown={onMoveDown}>
          {header}
        </ProjectGroupContextMenu>
      ) : (
        header
      )}
      {useTouchSheet ? (
        <ProjectGroupTouchSheet
          name={name}
          open={touchSheetOpen}
          onOpenChange={setTouchSheetOpen}
          onNewThread={() => onNewThread(projectId)}
          onMoveUp={onMoveUp}
          onMoveDown={onMoveDown}
        />
      ) : null}
      <SlidingDisclosure id={panelId} open={expanded} appear={false}>
        <ul className="gtd-project-group-rows flex flex-col">{children}</ul>
      </SlidingDisclosure>
    </div>
  );
}

/**
 * The Captains shelf's Shelved group: the Captains the user hid, behind a
 * quiet divider that reads as neither a project, a shelf nor a Captain. Folded
 * by default; it carries no New thread, reorder menu, drag or drop, since it is
 * no project. Its count is how many Captains it holds: none of them has a Needs
 * you item, since one that does stays in the main list.
 */
export function ShelvedGroup({
  grouped,
  families,
  expanded,
  onToggle,
  isCompactViewport,
  measureRef,
  measureIndex,
  children,
}: ShelvedGroupProps) {
  const panelId = useId();
  return (
    <div className="gtd-project-group" data-gtd-shelved-group="">
      <div
        ref={measureRef}
        data-index={measureIndex}
        data-gtd-columns={threadColumns(grouped)}
        className={cn(
          "gtd-project-group-header",
          isCompactViewport && "gtd-project-group-header-touch",
        )}
      >
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={panelId}
          aria-label={`Shelved, ${families} ${families === 1 ? "Captain" : "Captains"}`}
          className="gtd-project-group-toggle"
        >
          <span className="truncate">Shelved</span>
          <span className="gtd-shelved-count">{families}</span>
          <Icon
            name="ChevronDown"
            className={cn("gtd-chevron-motion size-3 shrink-0", !expanded && "-rotate-90")}
          />
          <span className="gtd-shelved-rule" />
        </button>
      </div>
      <SlidingDisclosure id={panelId} open={expanded}>
        <ul className="gtd-project-group-rows flex flex-col">
          <ShelvedRows value={true}>{children}</ShelvedRows>
        </ul>
      </SlidingDisclosure>
    </div>
  );
}

export interface ShelvedGroupProps extends HeaderMeasureProps {
  /** Whether the list groups by project; the divider starts where the thread titles do. */
  grouped: boolean;
  families: number;
  expanded: boolean;
  onToggle: () => void;
  isCompactViewport: boolean;
  children: ReactNode;
}

interface ProjectGroupHeaderProps extends React.HTMLAttributes<HTMLDivElement> {
  headerRef: (element: HTMLDivElement | null) => void;
  measureIndex: number | undefined;
  /** The folding panel's id, for the toggle's `aria-controls`. */
  panelId: string;
  name: string;
  families: number;
  attention: number;
  expanded: boolean;
  isCompactViewport: boolean;
  useTouchSheet: boolean;
  isDropOver: boolean;
  hasReorderMenu: boolean;
  onToggle: () => void;
  /** Absent on parked shelves, which draw no New thread button. */
  onNewThread?: () => void;
  onSortablePointerDown?: (event: React.PointerEvent<HTMLDivElement>) => void;
  /** Absent on a header with no long-press sheet. */
  longPressProps?: ReturnType<typeof useIosLongPress<HTMLElement>>;
}

const ProjectGroupHeader = forwardRef<HTMLDivElement, ProjectGroupHeaderProps>(
  function ProjectGroupHeader(
    {
      headerRef,
      measureIndex,
      panelId,
      name,
      families,
      attention,
      expanded,
      isCompactViewport,
      useTouchSheet,
      isDropOver,
      hasReorderMenu,
      onToggle,
      onNewThread,
      onSortablePointerDown,
      longPressProps,
      onContextMenu,
      onPointerDown,
      onPointerEnter,
      onPointerLeave,
      onPointerCancel,
      ...triggerProps
    },
    forwardedRef,
  ) {
    const toggleAriaLabel = `${name} project${expanded ? "" : `, ${spokenCount(families, attention)}`}`;
    const setCombinedRef = useCallback(
      (element: HTMLDivElement | null) => {
        headerRef(element);
        if (typeof forwardedRef === "function") forwardedRef(element);
        else if (forwardedRef !== null) forwardedRef.current = element;
      },
      [headerRef, forwardedRef],
    );

    return (
      <div
        {...triggerProps}
        ref={setCombinedRef}
        data-index={measureIndex}
        className={cn(
          "gtd-project-group-header group/pg",
          isCompactViewport && "gtd-project-group-header-touch",
        )}
        data-drop-target={isDropOver ? "true" : undefined}
        data-has-new={onNewThread === undefined ? undefined : ""}
        onContextMenu={onContextMenu}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onPointerCancel={onPointerCancel}
        // The pointer activator only: the sortable keeps keyboard reorder to the
        // context menu's Move up/down, and a bubbled Space on the toggle must
        // stay a toggle.
        onPointerDown={(event) => {
          onPointerDown?.(event);
          onSortablePointerDown?.(event);
        }}
        {...longPressProps}
      >
        <button
          type="button"
          onClick={onToggle}
          onKeyDown={(event) => {
            if (!useTouchSheet && hasReorderMenu) openMenuFromKeyboard(event);
          }}
          aria-expanded={expanded}
          aria-controls={panelId}
          aria-label={toggleAriaLabel}
          className="gtd-project-group-toggle"
        >
          <span className="gtd-disclosure gtd-project-group-icon">
            <Icon name="Folder" className={isCompactViewport ? "size-4" : "size-3"} />
          </span>
          <FadingText text={name} className="gtd-project-group-name" />
        </button>
        <HeaderButton
          label={`New thread in ${name}`}
          icon="Plus"
          className="gtd-project-group-new"
          omitTooltip={useTouchSheet}
          onClick={onNewThread}
        />
      </div>
    );
  },
);

function ProjectGroupContextMenu({
  name,
  onMoveUp,
  onMoveDown,
  children,
}: {
  name: string;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  children: ReactNode;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <MenuSurface aria-label={`${name} project actions`}>
        <ContextMenuGroup>
          {onMoveUp === undefined ? null : (
            <ContextMenuItem onSelect={onMoveUp}>
              <Icon name="ChevronUp" />
              Move up
            </ContextMenuItem>
          )}
          {onMoveDown === undefined ? null : (
            <ContextMenuItem onSelect={onMoveDown}>
              <Icon name="ChevronDown" />
              Move down
            </ContextMenuItem>
          )}
        </ContextMenuGroup>
      </MenuSurface>
    </ContextMenu>
  );
}

/**
 * Coarse-touch replacement for the header's hover-only New thread tooltip and
 * desktop right-click Move up/down menu, built on the kit DropdownMenu drawer.
 */
function ProjectGroupTouchSheet({
  name,
  open,
  onOpenChange,
  onNewThread,
  onMoveUp,
  onMoveDown,
}: {
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNewThread: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
}) {
  const select = (action: () => void) => () => {
    haptic("selection");
    action();
  };
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuContent mobileTitle={`${name} project actions`}>
        <DropdownMenuLabel>{name}</DropdownMenuLabel>
        <DropdownMenuItem className="min-h-11" onSelect={select(onNewThread)}>
          <Icon name="Plus" aria-hidden />
          <span className="truncate">New thread in {name}</span>
        </DropdownMenuItem>
        {onMoveUp === undefined ? null : (
          <DropdownMenuItem className="min-h-11" onSelect={select(onMoveUp)}>
            <Icon name="ChevronUp" aria-hidden />
            <span className="truncate">Move up</span>
          </DropdownMenuItem>
        )}
        {onMoveDown === undefined ? null : (
          <DropdownMenuItem className="min-h-11" onSelect={select(onMoveDown)}>
            <Icon name="ChevronDown" aria-hidden />
            <span className="truncate">Move down</span>
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Announce hidden totals without a trailing counter. */
function spokenCount(families: number, attention: number) {
  const threads = `${families} ${families === 1 ? "thread" : "threads"}`;
  if (attention <= 0) return threads;
  return `${threads}, ${attention} ${attention === 1 ? "needs" : "need"} you`;
}

/**
 * Omits the hover-only tooltip on coarse touch
 * pointers; fine pointers (wide or narrow) keep the tooltip. Draws nothing
 * without `onClick`, as on a parked shelf's header.
 */
function HeaderButton({
  label,
  icon,
  className,
  omitTooltip,
  onClick,
}: {
  label: string;
  icon: IconName;
  className: string;
  omitTooltip: boolean;
  onClick: (() => void) | undefined;
}) {
  if (onClick === undefined) return null;
  const button = (
    <button type="button" aria-label={label} onClick={onClick} className={className}>
      <Icon name={icon} className="size-3" />
    </button>
  );
  if (omitTooltip) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

export interface ProjectGroupProps extends HeaderMeasureProps {
  projectId: string;
  shelf: InboxShelf;
  name: string;
  families: number;
  attention: number;
  expanded: boolean;
  onToggle: () => void;
  onNewThread: (projectId: string) => void;
  /** Move handlers, absent where the move cannot run (edge groups, personal). */
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  isCompactViewport: boolean;
  /** Whether the row being dragged may lift to this project's top level. */
  dropAllowed: boolean;
  /** The group's sortable wiring; absent on groups bb will not reorder. */
  sortable?: ReturnType<typeof useSortable>;
  children: ReactNode;
}

function sortableStyle(sortable: ProjectGroupProps["sortable"]): CSSProperties | undefined {
  if (sortable === undefined) return undefined;
  return {
    transform: CSS.Transform.toString(sortable.transform),
    transition: sortable.transition,
  };
}
