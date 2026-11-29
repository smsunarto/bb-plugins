import { SlidingDisclosure } from "./sliding-disclosure";
import {
  useCallback,
  useEffect,
  useRef,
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
} from "../ui/context-menu";
import { ResponsiveDrawerShell } from "../ui/responsive-overlay";
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip";
import { Icon, type IconName } from "../hugeicon";
import { cn } from "../../lib/utils";
import { haptic } from "../../lib/native-shell";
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
 * The shelf still answers the larger question (can the user act?), so the
 * header carries only the project name. The count shows while the group is
 * folded, where it is the group's whole footprint: `needs-you / total` when
 * something in it asks for the user, the total alone otherwise. Hovering the
 * header trades the count for a new-thread button. Compact viewports keep the
 * count and button visible for touch access.
 *
 * Right-clicking the header offers "Move up" / "Move down", and a sortable
 * group drags by its header — both reorder the project in bb's own order,
 * the same order every shelf groups by, so the move lands identically under
 * each shelf. The menu, opened by Shift+F10 or the Menu key, stays as the
 * keyboard path: the sortable handle is pointer-only.
 *
 * The header is also the drop target that lifts a nested row back to the top
 * level of its project (see use-nest-drag), lit while a row that may drop
 * there is over it.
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
  const [hovered, setHovered] = useState(false);
  // Reaching the new-thread button by keyboard trades the count for it, as
  // hovering the header does.
  const [newFocusVisible, setNewFocusVisible] = useState(false);
  // Keyboard focus on the toggle shows the fold chevron, as hovering does.
  const [toggleFocusVisible, setToggleFocusVisible] = useState(false);
  const [touchSheetOpen, setTouchSheetOpen] = useState(false);
  const [touchPressed, setTouchPressed] = useState(false);
  const longPress = useIosLongPress<HTMLElement>(
    () => {
      setTouchSheetOpen(true);
    },
    {
      enabled: isCompactViewport,
      resolve: (element) => element.closest<HTMLElement>(".gtd-project-group-header"),
      mouse: true,
      onPressChange: (target) => setTouchPressed(target !== null),
    },
  );
  const showChevron = hovered || toggleFocusVisible;
  const count = attention > 0 ? `${attention} / ${families}` : `${families}`;
  const header = (
    <div
      ref={setHeaderRef}
      data-index={measureIndex}
      className={cn(
        "gtd-project-group-header group/pg",
        isCompactViewport && "gtd-project-group-header-touch",
        isCompactViewport && touchPressed && "bg-sidebar-accent",
      )}
      data-drop-target={drop.isOver ? "true" : undefined}
      data-new-focus-visible={newFocusVisible}
      onPointerEnter={(event) => {
        if (event.pointerType !== "touch") setHovered(true);
      }}
      onPointerLeave={() => setHovered(false)}
      onPointerCancel={() => setHovered(false)}
      // The pointer activator only: the sortable keeps keyboard reorder to the
      // context menu's Move up/down, and a bubbled Space on the toggle must
      // stay a toggle.
      onPointerDown={(event) => sortable?.listeners?.onPointerDown?.(event)}
      {...longPress}
    >
      <button
        type="button"
        onClick={onToggle}
        onFocus={(event) => setToggleFocusVisible(event.currentTarget.matches(":focus-visible"))}
        onBlur={() => setToggleFocusVisible(false)}
        onKeyDown={(event) => {
          if (!isCompactViewport && (onMoveUp !== undefined || onMoveDown !== undefined)) {
            openMenuFromKeyboard(event);
          }
        }}
        aria-expanded={expanded}
        aria-label={`${name} project${expanded ? "" : `, ${spokenCount(families, attention)}`}`}
        className="gtd-project-group-toggle"
      >
        <span className="gtd-disclosure gtd-project-group-chevron">
          <Icon
            key={showChevron ? "chevron" : "folder"}
            name={showChevron ? "ChevronDown" : "Folder"}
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
        isCompactViewport={isCompactViewport}
        onClick={() => onNewThread(projectId)}
        onFocusVisibleChange={setNewFocusVisible}
      />
    </div>
  );
  return (
    <div
      ref={sortable?.setNodeRef}
      className="gtd-project-group"
      data-project-id={projectId}
      data-dragging={sortable?.isDragging || undefined}
      style={sortableStyle(sortable)}
    >
      {isCompactViewport || (onMoveUp === undefined && onMoveDown === undefined) ? (
        header
      ) : (
        <ContextMenu>
          <ContextMenuTrigger asChild>{header}</ContextMenuTrigger>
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
      )}
      {isCompactViewport ? (
        <ProjectGroupActionSheet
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

/**
 * Touch replacement for the header's hover-only New thread tooltip and
 * desktop right-click Move up/down menu.
 */
function ProjectGroupActionSheet({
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
  // The sheet opens from a long-press while the finger is still down. Lifting
  // that finger synthesizes a `click` on the newly mounted backdrop without a
  // preceding `pointerdown`. Ignore dismissal requests from the shell until a
  // fresh pointerdown or keydown arrives after open.
  const canDismissRef = useRef(false);
  useEffect(() => {
    if (!open) {
      canDismissRef.current = false;
      return;
    }
    canDismissRef.current = false;
    const allow = () => {
      canDismissRef.current = true;
    };
    window.addEventListener("pointerdown", allow, true);
    window.addEventListener("keydown", allow, true);
    return () => {
      window.removeEventListener("pointerdown", allow, true);
      window.removeEventListener("keydown", allow, true);
    };
  }, [open]);

  const handleShellOpenChange = (next: boolean) => {
    if (!next && !canDismissRef.current) return;
    onOpenChange(next);
  };

  const run = (action: () => void) => () => {
    haptic("selection");
    onOpenChange(false);
    action();
  };
  return (
    <ResponsiveDrawerShell
      open={open}
      onOpenChange={handleShellOpenChange}
      srLabel={`${name} project actions`}
    >
      <div className="flex flex-col gap-1 px-2 pb-4 pt-1">
        <div className="px-3 pb-1 text-xs font-medium text-muted-foreground">{name}</div>
        <button
          type="button"
          onClick={run(onNewThread)}
          className="flex min-h-11 items-center gap-3 rounded-lg px-3 text-left text-sm text-foreground active:bg-state-active"
        >
          <Icon name="Plus" className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate">New thread in {name}</span>
        </button>
        {onMoveUp === undefined ? null : (
          <button
            type="button"
            onClick={run(onMoveUp)}
            className="flex min-h-11 items-center gap-3 rounded-lg px-3 text-left text-sm text-foreground active:bg-state-active"
          >
            <Icon name="ChevronUp" className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">Move up</span>
          </button>
        )}
        {onMoveDown === undefined ? null : (
          <button
            type="button"
            onClick={run(onMoveDown)}
            className="flex min-h-11 items-center gap-3 rounded-lg px-3 text-left text-sm text-foreground active:bg-state-active"
          >
            <Icon
              name="ChevronDown"
              className="size-4 shrink-0 text-muted-foreground"
              aria-hidden
            />
            <span className="truncate">Move down</span>
          </button>
        )}
      </div>
    </ResponsiveDrawerShell>
  );
}

/** The folded count in words: a screen reader reads the visible `2 / 5` as "2 slash 5". */
function spokenCount(families: number, attention: number) {
  const threads = `${families} ${families === 1 ? "thread" : "threads"}`;
  if (attention <= 0) return threads;
  return `${threads}, ${attention} ${attention === 1 ? "needs" : "need"} you`;
}

/**
 * The header's start button (New thread), reporting keyboard focus so the
 * header can hide its count. On compact viewports, omits the hover-only
 * tooltip; long-pressing the header or button opens the touch action sheet.
 */
function HeaderButton({
  label,
  icon,
  className,
  isCompactViewport,
  onClick,
  onFocusVisibleChange,
}: {
  label: string;
  icon: IconName;
  className: string;
  isCompactViewport: boolean;
  onClick: () => void;
  onFocusVisibleChange: (focusVisible: boolean) => void;
}) {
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
  if (isCompactViewport) return button;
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
