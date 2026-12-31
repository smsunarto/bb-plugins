import { SlidingDisclosure } from "./sliding-disclosure";
import {
  forwardRef,
  useCallback,
  useEffect,
  useId,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ContextMenu, ContextMenuTrigger } from "@bb-plugins/ui/context-menu";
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
import { ShelvedRows } from "./thread-row-frame";
import { MenuSurface, openMenuFromKeyboard } from "./menu-surface";
import { ProjectMenuItems } from "./project-menu-items";
import { SELECTED_TEXT, SELECTED_TINT, useHeaderSelection } from "../../hooks/use-thread-selection";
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

/** The kit drawer's 220 ms slide out, and a margin. */
const SHEET_CLOSE_MS = 270;

/**
 * One project inside a shelf: a header naming the project, then its rows.
 *
 * Right-clicking the header (or pressing Shift+F10 / Menu) opens the project's
 * menu — its folder, then Move up / Move down — on fine pointers, including
 * narrow desktop windows, while coarse touch long-press opens the kit
 * DropdownMenu bottom sheet.
 */
export function ProjectGroup({
  projectId,
  shelf,
  name,
  families,
  threadIds,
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
  // The kit's drawer keeps its body after a close. Unmounted instead once it has
  // slid away, the sheet stops reading and starts over at the next press.
  const [sheet, setSheet] = useState<"open" | "closing" | null>(null);
  useEffect(() => {
    if (sheet !== "closing") return;
    const timer = setTimeout(() => setSheet(null), SHEET_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [sheet]);
  const longPress = useIosLongPress<HTMLElement>(() => setSheet("open"), {
    enabled: useTouchSheet,
    resolve: (element) => element.closest<HTMLElement>(".gtd-project-group-header"),
    mouse: false,
  });
  // Snoozed holds threads the user put away: its headers carry no attention
  // color and no quick New thread, which belongs on live work.
  const parked = shelf === "snoozed";
  const panelId = useId();
  const headerSelection = useHeaderSelection(threadIds);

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
      selected={headerSelection.attributes}
      onToggleClick={headerSelection.onClick(onToggle)}
      onNewThread={
        parked
          ? undefined
          : () => {
              headerSelection.clear();
              onNewThread(projectId);
            }
      }
      onSortablePointerDown={(event) => sortable?.listeners?.onPointerDown?.(event)}
      longPressProps={longPress}
    />
  );

  // Rendered only while a menu is open.
  const menuItems = (
    <ProjectMenuItems
      projectId={projectId}
      canOpen={!isCoarsePointer}
      sheet={useTouchSheet}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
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
      {useTouchSheet ? (
        <>
          {header}
          {sheet === null ? null : (
            <ProjectGroupTouchSheet
              name={name}
              open={sheet === "open"}
              onOpenChange={(open) => setSheet(open ? "open" : "closing")}
              onNewThread={() => onNewThread(projectId)}
            >
              {menuItems}
            </ProjectGroupTouchSheet>
          )}
        </>
      ) : (
        <ContextMenu>
          <ContextMenuTrigger asChild>{header}</ContextMenuTrigger>
          <MenuSurface aria-label={`${name} project actions`}>{menuItems}</MenuSurface>
        </ContextMenu>
      )}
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
  families,
  expanded,
  onToggle,
  isCompactViewport,
  measureRef,
  measureIndex,
  children,
}: ShelvedGroupProps) {
  const panelId = useId();
  const selection = useHeaderSelection(NO_THREADS);
  return (
    <div className="gtd-project-group" data-gtd-shelved-group="">
      <div
        ref={measureRef}
        data-index={measureIndex}
        className={cn(
          "gtd-project-group-header",
          isCompactViewport ? "gtd-project-group-header-touch" : "select-none",
        )}
      >
        <button
          type="button"
          onClick={selection.onClick(onToggle)}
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
  selected: ReturnType<typeof useHeaderSelection>["attributes"];
  onToggleClick: (event: React.MouseEvent) => void;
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
      selected,
      onToggleClick,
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
        {...selected}
        ref={setCombinedRef}
        data-index={measureIndex}
        className={cn(
          "gtd-project-group-header group/pg",
          SELECTED_TINT,
          isCompactViewport ? "gtd-project-group-header-touch" : "select-none",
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
          onClick={onToggleClick}
          onKeyDown={(event) => {
            if (!useTouchSheet) openMenuFromKeyboard(event);
          }}
          aria-expanded={expanded}
          aria-controls={panelId}
          aria-label={toggleAriaLabel}
          className="gtd-project-group-toggle"
        >
          <span className="gtd-disclosure gtd-project-group-icon">
            <Icon name="Folder" className={isCompactViewport ? "size-4" : "size-3"} />
          </span>
          <FadingText text={name} className={cn("gtd-project-group-name", SELECTED_TEXT)} />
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

/** Shelved's header selects nothing: it stands for Captains put out of sight. */
const NO_THREADS: readonly string[] = [];

/**
 * Coarse-touch replacement for the header's hover-only New thread tooltip and
 * desktop right-click menu, built on the kit DropdownMenu drawer.
 */
function ProjectGroupTouchSheet({
  name,
  open,
  onOpenChange,
  onNewThread,
  children,
}: {
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onNewThread: () => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenu open={open} onOpenChange={onOpenChange}>
      <DropdownMenuContent mobileTitle={`${name} project actions`}>
        <DropdownMenuLabel className="truncate">{name}</DropdownMenuLabel>
        <DropdownMenuItem
          onSelect={() => {
            haptic("selection");
            onNewThread();
          }}
        >
          <Icon name="Plus" aria-hidden />
          <span className="truncate">New thread in {name}</span>
        </DropdownMenuItem>
        {children}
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
  /** Its threads, which a Shift-click on the header selects. */
  threadIds: readonly string[];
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
