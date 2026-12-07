import { SlidingDisclosure } from "./sliding-disclosure";
import { forwardRef, useCallback, useState, type CSSProperties, type ReactNode } from "react";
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
  // Snoozed and Settled hold threads the user put away: their headers carry
  // no attention color and no quick New thread, which belongs on live work.
  const parked = shelf === "snoozed" || shelf === "settled";

  const header = (
    <ProjectGroupHeader
      headerRef={setHeaderRef}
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
      <SlidingDisclosure open={expanded}>
        <ul className="gtd-project-group-rows flex flex-col">{children}</ul>
      </SlidingDisclosure>
    </div>
  );
}

export const SHELVED_LABEL = "Shelved";
const CAPTAINS = ["Captain", "Captains"] as const;

/**
 * The Captains shelf's Shelved group: the Captains the user hid, behind a
 * header drawn like a project's. Folded by default; it carries no New thread,
 * reorder menu, drag or drop, since it is no project. Its count is how many
 * Captains it holds: none of them has a Needs you item, since one that does
 * stays in the main list, and unread replies are not Needs you.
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
  return (
    <div className="gtd-project-group" data-gtd-shelved-group="">
      <ProjectGroupHeader
        headerRef={measureRef}
        measureIndex={measureIndex}
        name={SHELVED_LABEL}
        icon="Archive"
        noun="group"
        countNoun={CAPTAINS}
        families={families}
        attention={0}
        expanded={expanded}
        isCompactViewport={isCompactViewport}
        useTouchSheet={false}
        isDropOver={false}
        hasReorderMenu={false}
        onToggle={onToggle}
      />
      <SlidingDisclosure open={expanded}>
        <ul className="gtd-project-group-rows flex flex-col">{children}</ul>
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
  name: string;
  /** The resting glyph before the name; the chevron replaces it on hover. */
  icon?: IconName;
  /** What the toggle's accessible name calls the group, after its name. */
  noun?: string;
  /** What the folded count counts, singular and plural, for the accessible name. */
  countNoun?: readonly [string, string];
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
      name,
      icon = "Folder",
      noun = "project",
      countNoun = THREADS,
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
    const [hovered, setHovered] = useState(false);
    const [newFocusVisible, setNewFocusVisible] = useState(false);
    const [toggleFocusVisible, setToggleFocusVisible] = useState(false);
    const showChevron = hovered || toggleFocusVisible;
    const count = attention > 0 ? `${attention} / ${families}` : `${families}`;
    const toggleAriaLabel = `${name} ${noun}${expanded ? "" : `, ${spokenCount(families, attention, countNoun)}`}`;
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
        data-new-focus-visible={newFocusVisible}
        onContextMenu={onContextMenu}
        onPointerEnter={(event) => {
          onPointerEnter?.(event);
          if (event.pointerType !== "touch") setHovered(true);
        }}
        onPointerLeave={(event) => {
          onPointerLeave?.(event);
          setHovered(false);
        }}
        onPointerCancel={(event) => {
          onPointerCancel?.(event);
          setHovered(false);
        }}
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
          onFocus={(event) => setToggleFocusVisible(event.currentTarget.matches(":focus-visible"))}
          onBlur={() => setToggleFocusVisible(false)}
          onKeyDown={(event) => {
            if (!useTouchSheet && hasReorderMenu) openMenuFromKeyboard(event);
          }}
          aria-expanded={expanded}
          aria-label={toggleAriaLabel}
          className="gtd-project-group-toggle"
        >
          <span className="gtd-disclosure gtd-project-group-chevron">
            <Icon
              key={showChevron ? "chevron" : icon}
              name={showChevron ? "ChevronDown" : icon}
              className={cn(
                "gtd-chevron-motion",
                isCompactViewport ? "size-4" : "size-3",
                showChevron && !expanded && "-rotate-90",
              )}
            />
          </span>
          <FadingText text={name} className="gtd-project-group-name" />
          {expanded ? null : (
            <span
              className={cn("gtd-project-group-count", attention > 0 && "gtd-project-group-attn")}
            >
              {count}
            </span>
          )}
        </button>
        <HeaderButton
          label={`New thread in ${name}`}
          icon="Plus"
          className="gtd-project-group-new"
          omitTooltip={useTouchSheet}
          onClick={onNewThread}
          onFocusVisibleChange={setNewFocusVisible}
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

const THREADS = ["thread", "threads"] as const;

/** The folded count in words: a screen reader reads the visible `2 / 5` as "2 slash 5". */
function spokenCount(families: number, attention: number, [one, many]: readonly [string, string]) {
  const threads = `${families} ${families === 1 ? one : many}`;
  if (attention <= 0) return threads;
  return `${threads}, ${attention} ${attention === 1 ? "needs" : "need"} you`;
}

/**
 * The header's start button (New thread), reporting keyboard focus so the
 * header can hide its count. Omits the hover-only tooltip on coarse touch
 * pointers; fine pointers (wide or narrow) keep the tooltip. Draws nothing
 * without `onClick`, as on a parked shelf's header.
 */
function HeaderButton({
  label,
  icon,
  className,
  omitTooltip,
  onClick,
  onFocusVisibleChange,
}: {
  label: string;
  icon: IconName;
  className: string;
  omitTooltip: boolean;
  onClick: (() => void) | undefined;
  onFocusVisibleChange: (focusVisible: boolean) => void;
}) {
  if (onClick === undefined) return null;
  const button = (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      onFocus={(event) => onFocusVisibleChange(event.currentTarget.matches(":focus-visible"))}
      onBlur={() => onFocusVisibleChange(false)}
      className={className}
    >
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
