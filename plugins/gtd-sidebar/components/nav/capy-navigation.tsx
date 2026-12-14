import { memo, useRef, type MouseEvent } from "react";
import {
  experimental_ShortcutHint as ShortcutHint,
  experimental_SidebarNavigationIcon as NavigationIcon,
  experimental_useSidebarNavigation as useSidebarNavigation,
  experimental_useSidebarNavigationSplit as useSidebarNavigationSplit,
  type ExperimentalSidebarNavigationActions as NavigationActions,
  type ExperimentalSidebarNavigationItem as NavigationItem,
  type ExperimentalSidebarNavigationProps,
} from "@get-bb/plugin-sdk/app";
import { moreSummary, navigationLabel } from "./navigation-label";
import { cn } from "@bb-plugins/ui/utils";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import {
  ContextMenu,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@bb-plugins/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Icon } from "../hugeicon";
import { MenuSurface } from "../inbox/menu-surface";
import { useCaptainAvailability } from "../../hooks/use-captain";
import { openNewCaptain, useHasSidebarActions } from "../../lib/sidebar-actions-bridge";
import { ROW_HOVER } from "../inbox/row-motion";
import { markScrolled, revealFocusedRow, useNavScroll } from "./nav-scroll";

/**
 * Linear's nav row (BBP-310): 32px, the rows' radius, an 8px icon gap, an
 * instant hover fill that lifts the label, and a selected fill one step
 * stronger than hover.
 */
const ROW_CLASS = cn(
  "flex h-8 w-full min-w-0 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2",
  // A coarse pointer keeps a 44px target at every width; the phone nav sets its own.
  "pointer-coarse:h-11",
  "text-left text-[13px] leading-none font-medium text-sidebar-foreground",
  "outline-none select-none",
  ROW_HOVER,
  "hover:text-sidebar-accent-foreground",
  "focus-visible:ring-1 focus-visible:ring-sidebar-ring focus-visible:ring-inset",
  "disabled:cursor-default disabled:opacity-50",
  "aria-[current=page]:bg-surface-selected aria-[current=page]:text-sidebar-accent-foreground",
);

/** Vertical padding expands truncate's clip box for descenders without moving the baseline. */
const LABEL_CLASS = "min-w-0 flex-1 truncate py-1 -my-1";

/** Modifier clicks open the destination in a browser tab, as in bb's own navigation. */
function activationTarget(event: MouseEvent): "current" | "tab" {
  return event.metaKey || event.ctrlKey || event.button === 1 ? "tab" : "current";
}

export const NEW_CAPTAIN_NAV_ITEM_ID = "gtd-sidebar/new-captain";

export function CapyNavigation({ isCompactViewport }: ExperimentalSidebarNavigationProps) {
  const navigation = useSidebarNavigation();
  const { items, activeItemId, isShortcutModifierHeld, actions } = navigation;
  const { available, reserveRow: captainExpected } = useCaptainAvailability();
  const hasActions = useHasSidebarActions();
  // Only the active GTD inbox publishes actions, in a layout effect before paint.
  const reserveRow = hasActions && captainExpected;
  const showNewCaptain = available && hasActions;
  const isCoarsePointer = usePointerCoarse();
  const isPhone = isCompactViewport && isCoarsePointer;
  const hidden = items.filter((item) => !item.isVisible);
  const visible = items.filter((item) => item.isVisible);
  const scroller = useNavScroll(activeItemId, isPhone, visible.length + (reserveRow ? 1 : 0));

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <nav
          aria-label="Navigation"
          data-gtd-compact-nav={isCompactViewport || undefined}
          data-gtd-phone-nav={isPhone || undefined}
          className={cn("flex shrink-0 flex-col px-2 py-1", !isPhone && "gap-1")}
        >
          <div
            ref={scroller}
            className={cn("relative flex min-h-0 flex-col", !isPhone && "gap-1")}
            data-gtd-nav-scroll=""
            onScroll={markScrolled}
            onFocus={revealFocusedRow}
          >
            {visible.map((item) => (
              <NavigationRow
                key={item.id}
                item={item}
                isActive={item.action.kind !== "new-thread" && item.id === activeItemId}
                showShortcut={isShortcutModifierHeld}
                actions={actions}
              />
            ))}
            {showNewCaptain ? (
              <NewCaptainRow />
            ) : reserveRow ? (
              <div aria-hidden className={cn(ROW_CLASS, "invisible")} />
            ) : null}
          </div>
          {hidden.length > 0 ? <MoreRow hidden={hidden} actions={actions} /> : null}
        </nav>
      </ContextMenuTrigger>
      <MenuSurface>
        <ContextMenuGroup>
          <ContextMenuItem onSelect={() => actions.openCustomize()}>
            <Icon name="Settings" className="size-3.5" aria-hidden />
            Customize navigation…
          </ContextMenuItem>
        </ContextMenuGroup>
      </MenuSurface>
    </ContextMenu>
  );
}

/**
 * Starts a new Captain through the mounted inbox's dialog. Uses the navigation
 * row styling and item attribute so desktop and phone layouts match New thread
 * and Search without extra rules.
 */
function NewCaptainRow() {
  return (
    <button
      type="button"
      data-sidebar-navigation-item={NEW_CAPTAIN_NAV_ITEM_ID}
      className={ROW_CLASS}
      onClick={() => openNewCaptain()}
    >
      <Icon name="Anchor" className="gtd-nav-icon size-4 shrink-0" aria-hidden />
      <span className={LABEL_CLASS}>New Captain</span>
    </button>
  );
}

const NavigationRow = memo(function NavigationRow({
  item,
  isActive,
  showShortcut,
  actions,
}: {
  item: NavigationItem;
  isActive: boolean;
  showShortcut: boolean;
  actions: NavigationActions;
}) {
  const { splitProps } = useSidebarNavigationSplit(item.id);
  const { badge } = item;
  return (
    <button
      type="button"
      {...splitProps}
      // bb's own list rows carry the item id here; keyboard tools such as
      // Vimium find rows by it rather than by their translatable labels.
      data-sidebar-navigation-item={item.id}
      className={ROW_CLASS}
      disabled={item.isDisabled}
      aria-busy={item.isLoading || undefined}
      aria-current={isActive ? "page" : undefined}
      aria-label={navigationLabel(item)}
      title={navigationLabel(item)}
      aria-keyshortcuts={item.shortcut?.ariaKeyShortcuts}
      onClick={(event) => actions.activate(item.id, { target: activationTarget(event) })}
      onAuxClick={(event) => {
        if (event.button === 1) actions.activate(item.id, { target: "tab" });
      }}
    >
      <NavigationIcon icon={item.icon} className="gtd-nav-icon size-4 shrink-0" />
      <span className={LABEL_CLASS}>{item.label}</span>
      {showShortcut && item.shortcut !== null ? (
        <ShortcutHint
          shortcut={{
            label: item.shortcut.label,
            ariaKeyshortcuts: item.shortcut.ariaKeyShortcuts,
          }}
          className="shrink-0"
        />
      ) : badge !== null ? (
        // Linear's count: a plain number in the row's own tone, no pill. The
        // phone nav turns the same element into a dot (app.css).
        <span aria-hidden className="gtd-nav-badge ml-auto shrink-0 text-xs tabular-nums">
          {badge.count === undefined ? (badge.text ?? "•") : badge.count > 99 ? "99+" : badge.count}
        </span>
      ) : null}
    </button>
  );
});

/** Items the user hid stay reachable here, with the editor that unhides them. */
function MoreRow({ hidden, actions }: { hidden: NavigationItem[]; actions: NavigationActions }) {
  const { title, tone } = moreSummary(hidden);
  // A pick runs on select, the one event every input and the phone sheet
  // fire; the click before it, when there is one, says whether a modifier
  // asked for a browser tab.
  const target = useRef<"current" | "tab">("current");
  const activate = (id: string) => {
    actions.activate(id, { target: target.current });
    target.current = "current";
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-sidebar-navigation-more=""
          aria-label={title}
          title={title}
          className={ROW_CLASS}
        >
          <Icon name="MoreHorizontal" className="gtd-nav-icon size-4 shrink-0" aria-hidden />
          <span className={LABEL_CLASS}>More</span>
          {tone && (
            <span
              aria-hidden
              data-tone={tone}
              className="gtd-menu-dot size-1.5 shrink-0 rounded-full bg-primary"
            />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="bottom" align="start" mobileTitle="More" className="min-w-48">
        <DropdownMenuGroup>
          {hidden.map((item) => (
            <DropdownMenuItem
              key={item.id}
              textValue={item.label}
              aria-label={navigationLabel(item)}
              aria-busy={item.isLoading || undefined}
              disabled={item.isDisabled}
              onClick={(event) => {
                target.current = activationTarget(event);
              }}
              onSelect={() => activate(item.id)}
            >
              <NavigationIcon icon={item.icon} className="size-3.5 shrink-0" />
              <span className="max-w-52 truncate" title={navigationLabel(item)}>
                {item.label}
              </span>
              {item.badge && (
                <span
                  aria-hidden
                  data-tone={item.badge.tone}
                  className="gtd-menu-dot size-1.5 shrink-0 rounded-full bg-primary"
                />
              )}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuItem onSelect={() => actions.openCustomize()}>
            <Icon name="Settings" className="size-3.5 shrink-0" aria-hidden />
            Customize navigation…
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
