import { useId, useState, type ReactNode } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { cn } from "@bb-plugins/ui/utils";
import { haptic } from "@bb-plugins/ui/lib/native-shell";
import { Icon } from "../hugeicon";
import { openMenuFromKeyboard } from "./menu-surface";
import { FadingText } from "./thread-details";
import { SlidingDisclosure } from "./sliding-disclosure";
import { SELECTED_TEXT, SELECTED_TINT, useHeaderSelection } from "../../hooks/use-thread-selection";
import { useIosLongPress } from "../../hooks/use-ios-long-press";
import type { HeaderMeasureProps } from "../../hooks/use-inbox-window";
import {
  normalizeGroupIcon,
  THREAD_GROUP_ICONS,
  type CustomGroupMeta,
  type ThreadGroupIconName,
} from "../../lib/thread-groups";

export interface ThreadGroupActions {
  onRename: (groupId: string) => void;
  onChangeIcon: (groupId: string, icon: ThreadGroupIconName) => void;
  onPinGroup: (groupId: string, pin: boolean) => void;
  onSnoozeGroup: (groupId: string) => void;
  onSettleGroup: (groupId: string) => void;
  onUngroup: (groupId: string) => void;
}

export interface ThreadGroupSectionProps extends HeaderMeasureProps {
  meta: CustomGroupMeta;
  families: number;
  /** Its threads, which a Shift-click on the header selects. */
  threadIds: readonly string[];
  expanded: boolean;
  allPinned: boolean;
  canSnoozeAny: boolean;
  canSettleAny: boolean;
  isCompactViewport: boolean;
  onToggle: () => void;
  actions: ThreadGroupActions;
  children: ReactNode;
}

/**
 * Collapsible cross-project thread group header and its member rows.
 * Shows urgent status and thread count when collapsed, and opens one shared
 * actions menu (rename, icon, pin, snooze, settle, ungroup) from the header's
 * button, right-click, keyboard menu key, or mobile long-press.
 */
export function ThreadGroupSection({
  meta,
  families,
  threadIds,
  expanded,
  allPinned,
  canSnoozeAny,
  canSettleAny,
  isCompactViewport,
  onToggle,
  actions,
  measureRef,
  measureIndex,
  children,
}: ThreadGroupSectionProps) {
  const { group, urgency } = meta;
  const iconName = normalizeGroupIcon(group.icon);
  const panelId = useId();
  const headerSelection = useHeaderSelection(threadIds);
  const isCoarsePointer = usePointerCoarse();
  const useTouchSheet = isCompactViewport && isCoarsePointer;
  const [menuOpen, setMenuOpen] = useState(false);

  const longPress = useIosLongPress<HTMLElement>(() => setMenuOpen(true), {
    enabled: useTouchSheet,
    resolve: (element) => element.closest<HTMLElement>(".gtd-project-group-header"),
    mouse: false,
  });

  const collapsedSummary = !expanded
    ? urgency.urgentCount > 0
      ? `, ${families} ${families === 1 ? "thread" : "threads"}, ${urgency.urgentCount} urgent`
      : `, ${families} ${families === 1 ? "thread" : "threads"}`
    : "";
  const toggleAriaLabel = `${group.name} group${collapsedSummary}`;

  const runAction = (fn: () => void) => () => {
    if (useTouchSheet) haptic("selection");
    fn();
  };
  const itemClass = "max-md:min-h-11 pointer-coarse:min-h-11";

  return (
    <div className="gtd-project-group" data-gtd-custom-group={group.id}>
      <div
        ref={measureRef}
        data-index={measureIndex}
        data-gtd-custom-group-header={group.id}
        {...headerSelection.attributes}
        className={cn(
          "gtd-project-group-header gtd-custom-group-header group/pg",
          SELECTED_TINT,
          isCompactViewport ? "gtd-project-group-header-touch" : "select-none",
        )}
        onContextMenu={(event) => {
          if (useTouchSheet) return;
          event.preventDefault();
          event.stopPropagation();
          setMenuOpen(true);
        }}
        {...longPress}
      >
        <button
          type="button"
          onClick={headerSelection.onClick(onToggle)}
          onKeyDown={(event) => {
            if (!useTouchSheet) openMenuFromKeyboard(event);
          }}
          aria-expanded={expanded}
          aria-controls={panelId}
          aria-label={toggleAriaLabel}
          className="gtd-project-group-toggle"
        >
          <span className="gtd-disclosure gtd-project-group-icon">
            <Icon name={iconName} className={isCompactViewport ? "size-4" : "size-3"} aria-hidden />
          </span>
          <FadingText text={group.name} className="gtd-project-group-name" />
          <Icon
            name="ChevronDown"
            aria-hidden
            className={cn(
              "gtd-chevron-motion size-3 shrink-0 text-muted-foreground",
              !expanded && "-rotate-90",
            )}
          />
          {!expanded ? (
            <span className="gtd-custom-group-badges ml-auto flex shrink-0 items-center gap-1 pr-6">
              {urgency.urgentCount > 0 ? (
                <span
                  data-gtd-group-urgent={urgency.urgentCount}
                  aria-label={`${urgency.urgentCount} urgent`}
                  className={cn(
                    "shrink-0 rounded bg-muted px-1 font-mono text-2xs",
                    urgency.tone === "error" ? "text-destructive-text" : "text-attention",
                  )}
                >
                  {urgency.urgentCount > 99 ? "99+" : urgency.urgentCount}
                </span>
              ) : urgency.hasWorking ? (
                <span
                  data-gtd-group-working=""
                  aria-label="Working"
                  className="size-1.5 shrink-0 rounded-full bg-attention"
                />
              ) : null}
              <span
                data-gtd-group-count={families}
                className={cn(
                  "shrink-0 font-mono text-2xs text-muted-foreground tabular-nums",
                  SELECTED_TEXT,
                )}
              >
                {families}
              </span>
            </span>
          ) : null}
        </button>

        <DropdownMenu
          open={menuOpen}
          onOpenChange={(open) => {
            if (open) headerSelection.clear();
            setMenuOpen(open);
          }}
        >
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={`${group.name} group actions`}
              onClick={(event) => event.stopPropagation()}
              className="gtd-project-group-new gtd-custom-group-more"
            >
              <Icon name="MoreHorizontal" className={isCompactViewport ? "size-4" : "size-3.5"} />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" mobileTitle={`${group.name} group actions`}>
            <DropdownMenuLabel className="truncate">{group.name}</DropdownMenuLabel>
            <DropdownMenuItem
              className={itemClass}
              onSelect={runAction(() => actions.onRename(group.id))}
            >
              <Icon name="Edit" className="size-4 shrink-0" aria-hidden />
              <span className="truncate">Rename / edit…</span>
            </DropdownMenuItem>
            <fieldset
              aria-label="Quick icon picker"
              className="grid grid-cols-5 gap-1 border-0 px-2 py-1"
            >
              {THREAD_GROUP_ICONS.map((candidate) => (
                <button
                  key={candidate}
                  type="button"
                  aria-label={`Set icon ${candidate}`}
                  aria-pressed={candidate === iconName}
                  onClick={() => {
                    runAction(() => actions.onChangeIcon(group.id, candidate))();
                    setMenuOpen(false);
                  }}
                  className={cn(
                    "flex size-7 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground",
                    "max-md:size-11 pointer-coarse:size-11",
                    candidate === iconName && "bg-surface-selected text-foreground",
                  )}
                >
                  <Icon name={candidate} className="size-3.5" aria-hidden />
                </button>
              ))}
            </fieldset>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className={itemClass}
              onSelect={runAction(() => actions.onPinGroup(group.id, !allPinned))}
            >
              <Icon name="Pin" className="size-4 shrink-0" aria-hidden />
              <span className="truncate">{allPinned ? "Unpin group" : "Pin group"}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className={itemClass}
              disabled={!canSnoozeAny}
              onSelect={runAction(() => actions.onSnoozeGroup(group.id))}
            >
              <Icon name="Clock" className="size-4 shrink-0" aria-hidden />
              <span className="truncate">Snooze group</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className={itemClass}
              disabled={!canSettleAny}
              onSelect={runAction(() => actions.onSettleGroup(group.id))}
            >
              <Icon name="Check" className="size-4 shrink-0" aria-hidden />
              <span className="truncate">Settle group</span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className={cn(itemClass, "text-destructive-text")}
              onSelect={runAction(() => actions.onUngroup(group.id))}
            >
              <Icon name="X" className="size-4 shrink-0" aria-hidden />
              <span className="truncate">Ungroup</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <SlidingDisclosure id={panelId} open={expanded} appear={false}>
        <ul className="gtd-project-group-rows flex flex-col">{children}</ul>
      </SlidingDisclosure>
    </div>
  );
}
