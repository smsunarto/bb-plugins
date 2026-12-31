import { RailMenuContent, RailSubMenu } from "./rail-menu";
import {
  Component,
  memo,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  experimental_useSidebarNavigation as useNavigation,
  experimental_SidebarNavigationIcon as NavigationIcon,
  experimental_useServers as useServers,
  useBbNavigate,
  type ExperimentalSidebarNavigationItem as Item,
  type ExperimentalSidebarNavigationActions as Actions,
  type ExperimentalSidebarNavigationProps,
} from "@get-bb/plugin-sdk/app";
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
  useMenuItemHover,
} from "@bb-plugins/ui/dropdown-menu";
import { TooltipProvider, Tooltip, TooltipTrigger, TooltipContent } from "@bb-plugins/ui/tooltip";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { Icon as BbIcon } from "@bb-plugins/ui/icon";
import { Icon } from "../hugeicon";
import { OverlayScrollbar } from "../inbox/overlay-scrollbar";
import {
  useNextCount,
  openNewCaptain,
  useHasSidebarActions,
} from "../../lib/sidebar-actions-bridge";
import { useCaptainAvailability } from "../../hooks/use-captain";
import { defaults, SOURCE_CONTROL, useRailOptions } from "./rail-header";
import { activationTarget, NavMenuItem, useDestination } from "./nav-item";
import { RailReorder, useIconLifted, useMovableTile } from "./rail-reorder";
import { MenuShimmer, Shimmer } from "../shimmer";
import { moreSummary } from "./navigation-label";

function Tip({
  label,
  children,
  onEscapeKeyDown,
}: {
  label: string;
  children: ReactNode;
  onEscapeKeyDown?: () => void;
}) {
  const [open, setOpen] = useState(false);
  // Radix keeps a hover's timer through a press, so it can ask to open mid-drag.
  if (useIconLifted() && open) setOpen(false);
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="right" onEscapeKeyDown={onEscapeKeyDown}>
        <span className="truncate">{label}</span>
      </TooltipContent>
    </Tooltip>
  );
}
const Destination = memo(function Destination({
  item,
  actions,
  active,
}: {
  item: Item;
  actions: Actions;
  active: boolean;
}) {
  const props = useDestination(item, actions, active);
  return (
    <Tip label={props["aria-label"]}>
      <button {...props} {...useMovableTile(item.id, props)} className="gtd-tile">
        <NavigationIcon icon={item.icon} className="size-3.5" />
      </button>
    </Tip>
  );
});
function ServerMenu() {
  const servers = useServers();
  const navigate = useBbNavigate();
  const host = servers?.servers.find((s) => s.active)?.name || window.location.hostname || "bb";
  return (
    <RailSubMenu label="Server">
      {servers?.status === "loading" ? (
        <MenuShimmer />
      ) : servers?.servers.length ? (
        servers.servers.map((s) => (
          <DropdownMenuItem key={s.id} disabled={s.active} onSelect={() => servers.switchTo(s.id)}>
            <span className="max-w-52 truncate" title={s.name}>
              {s.name}
            </span>
          </DropdownMenuItem>
        ))
      ) : (
        <DropdownMenuItem disabled>
          <span className="max-w-52 truncate" title={host}>
            {host}
          </span>
        </DropdownMenuItem>
      )}
      {servers?.addServer && (
        <DropdownMenuItem onSelect={() => servers.addServer?.()}>Add server…</DropdownMenuItem>
      )}
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => navigate.experimental_toSettings({ section: "machines" })}>
        Machines
      </DropdownMenuItem>
      <DropdownMenuItem onSelect={() => navigate.experimental_toSettings({ section: "general" })}>
        Settings
      </DropdownMenuItem>
    </RailSubMenu>
  );
}
/**
 * Right and Left move between a row and its pin; Up and Down go on from the
 * pin's own row. Radix moves between the rows, whose own keys unlight the
 * hovered row; the pin's do it here.
 */
function movePinFocus(event: KeyboardEvent<HTMLElement>, clearHover: () => void) {
  const { key, currentTarget, target } = event;
  const [row, pin] = currentTarget.children as unknown as HTMLElement[];
  if (target !== pin) {
    if (key === "ArrowRight") pin!.focus();
  } else if (key === " ") {
    event.stopPropagation(); // Radix would add it to a typeahead.
  } else if (key.startsWith("Arrow")) {
    event.preventDefault();
    clearHover();
    const menu = currentTarget.closest(".gtd-rail-menu")!;
    const rows = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    const at = rows.indexOf(row!);
    const ahead =
      key === "ArrowLeft"
        ? [row!]
        : key === "ArrowUp"
          ? rows.slice(0, at).reverse()
          : key === "ArrowDown"
            ? rows.slice(at + 1)
            : [];
    ahead.find((next) => !next.hasAttribute("data-disabled"))?.focus();
  }
}
/** An item's row in More: the item, then its pin, which lights the row as the item does. */
function PinRow({
  label,
  on,
  onToggle,
  onClose,
  children,
}: {
  label: string;
  /** Undefined until the saved pins are known. */
  on: boolean | undefined;
  onToggle: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const { hoverProps, clearLastHovered } = useMenuItemHover();
  return (
    <div
      role="none"
      className="gtd-rail-row"
      onKeyDown={(event) => movePinFocus(event, clearLastHovered)}
    >
      {children}
      {/* The tooltip takes Escape first, so it closes the menu too. */}
      <Tip label={on ? "Unpin from rail" : "Pin to rail"} onEscapeKeyDown={onClose}>
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={on ?? "mixed"}
          aria-label={"Pin " + label + " to rail"}
          className="gtd-rail-pin"
          disabled={on === undefined}
          onClick={onToggle}
          {...hoverProps}
        >
          {on === undefined ? null : <BbIcon name="Pin" className="size-3.5" aria-hidden />}
        </button>
      </Tip>
    </div>
  );
}
const More = memo(function More({
  items,
  hidden,
  rail,
  actions,
  activeItemId,
  captain,
}: {
  items: Item[];
  hidden: Item[];
  rail: ReturnType<typeof useRailOptions>;
  actions: Actions;
  activeItemId: string | null;
  captain: boolean;
}) {
  const mounted = useHasSidebarActions();
  const navigate = useBbNavigate();
  const { failure, options, pinned, togglePin, state, retry } = rail;
  const title = failure ? "More · " + failure : moreSummary(hidden).title;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  // The compact sheet has no anchor to follow.
  const anchored = !useIsCompactViewport();
  const tiles = items.length - hidden.length;
  const opened = useRef({ top: 0, tiles });
  const [offset, setOffset] = useState(0);
  // A pin moves this button by a tile. Hold the menu where it opened, so the
  // next pin stays under the pointer.
  useLayoutEffect(() => {
    if (!open || !anchored || tiles === opened.current.tiles) return;
    opened.current.tiles = tiles;
    setOffset(opened.current.top - trigger.current!.getBoundingClientRect().top);
  }, [open, anchored, tiles]);
  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        if (next && anchored) {
          opened.current = { top: trigger.current!.getBoundingClientRect().top, tiles };
          setOffset(0);
        }
        setOpen(next);
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          ref={trigger}
          type="button"
          className="gtd-tile"
          aria-current={hidden.some((i) => i.id === activeItemId) ? "page" : undefined}
          title={title}
          aria-label={title}
        >
          {failure ? "!" : <Icon name="MoreHorizontal" className="size-3.5" />}
        </button>
      </DropdownMenuTrigger>
      <RailMenuContent
        side="right"
        align="start"
        alignOffset={offset}
        sticky="always"
        mobileTitle="More"
        className="gtd-rail-menu"
      >
        {items.map((item) => (
          <PinRow
            key={item.id}
            label={item.label}
            on={state === "ready" ? pinned(item.id) : undefined}
            onToggle={() => togglePin(item.id)}
            onClose={() => setOpen(false)}
          >
            <NavMenuItem
              item={item}
              aria-current={item.id === activeItemId ? "page" : undefined}
              onSelect={() => actions.activate(item.id, { target: "current" })}
            >
              {item.shortcut && <span className="gtd-menu-shortcut">{item.shortcut.label}</span>}
            </NavMenuItem>
          </PinRow>
        ))}
        {captain && mounted && (
          <DropdownMenuItem onSelect={() => openNewCaptain()}>
            <Icon name="Anchor" className="size-3.5 shrink-0" aria-hidden />
            New Captain
          </DropdownMenuItem>
        )}
        {items.length === 0 && (
          <DropdownMenuItem
            onSelect={() => navigate.experimental_toSettings({ section: "appearance" })}
          >
            Appearance
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        {options}
        <ServerMenu />
        {failure && (
          <div className="gtd-rail-failure">
            <div role="alert" className="truncate px-2 py-1.5" title={failure}>
              {failure}
            </div>
            {state === "failed" && (
              <DropdownMenuItem
                onSelect={(event) => {
                  event.preventDefault();
                  retry();
                }}
              >
                Retry
              </DropdownMenuItem>
            )}
          </div>
        )}
      </RailMenuContent>
    </DropdownMenu>
  );
});
function Home({ actions, isHomeActive }: { actions: Actions; isHomeActive: boolean }) {
  const count = useNextCount();
  const homeLabel = useId();
  const home = count ? "Threads · " + count + " Next Action" : "Threads";
  return (
    <Tip label={home}>
      <button
        type="button"
        // Vimium locates Home by the same rail and label as bundled Navigation.
        className="gtd-tile"
        aria-label="Home"
        aria-labelledby={homeLabel}
        aria-current={isHomeActive ? "page" : undefined}
        onClick={(e) => actions.goHome({ target: activationTarget(e) })}
      >
        <span id={homeLabel} className="sr-only">
          {home}
        </span>
        <Icon name="Home" className="size-3.5" />
      </button>
    </Tip>
  );
}
function Rail() {
  const { items, actions, activeItemId, isHomeActive } = useNavigation();
  const rail = useRailOptions();
  const { pinned, customOrder: custom, saveCustomOrder } = rail;
  const compact = useIsCompactViewport();
  const loading = rail.blank && rail.state === "loading";
  const { available: captain, reserveSourceControl } = useCaptainAvailability();
  const { all, shown, hidden } = useMemo(() => {
    const all = items.filter((item) => item.action.kind !== "new-thread");
    const shown: Item[] = [];
    const hidden: Item[] = [];
    // Which items are pinned is unknown until settings load.
    if (!loading) for (const item of all) (pinned(item.id) ? shown : hidden).push(item);
    // Until the user moves an icon, the default ones lead whatever bb's order is.
    const rank = (i: Item) => (defaults.includes(i.id) ? defaults.indexOf(i.id) : 1.5);
    if (!custom) shown.sort((a, b) => rank(a) - rank(b));
    return { all, shown, hidden };
  }, [items, pinned, loading, custom]);
  /**
   * Takes the pinned ids in their new order. The rail follows bb's own order,
   * but bb can't say whether the user chose it, so the first move is recorded
   * beside the pins. It goes to bb first: until the record is saved too, a
   * reload or another window still puts the default icons in front.
   */
  function reorder(ids: readonly string[]) {
    const before = items.map((item) => item.id);
    const pinnedIds = new Set(ids);
    const next = [...ids];
    // Pinned icons trade places only with each other, so the rest stay put.
    actions.setOrder(before.map((id) => (pinnedIds.has(id) ? next.shift()! : id)));
    if (!custom) saveCustomOrder(() => actions.setOrder(before));
  }
  // Tiles still to come: every pinned one, or just a pinned Source Control.
  const waiting = loading
    ? defaults
    : reserveSourceControl &&
        pinned(SOURCE_CONTROL) &&
        !shown.some((item) => item.id === SOURCE_CONTROL)
      ? [SOURCE_CONTROL]
      : [];
  const ref = useRef<HTMLDivElement>(null);
  return (
    <TooltipProvider>
      <nav
        aria-label="Navigation"
        data-testid="app-nav-rail"
        className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 pb-2"
      >
        <div className="relative min-h-0 w-full flex-1">
          <div ref={ref} className="gtd-rail-scroll">
            <RailReorder
              items={shown}
              enabled={rail.state === "ready" && !compact}
              onReorder={reorder}
              className="flex flex-col items-center gap-1 py-1 max-md:py-0"
            >
              <Home actions={actions} isHomeActive={isHomeActive} />
              {waiting.map((id) => (
                <div key={id} aria-hidden="true" className="gtd-tile pointer-events-none">
                  <Shimmer className="size-3.5" />
                </div>
              ))}
              {shown.map((i) => (
                <Destination key={i.id} item={i} actions={actions} active={activeItemId === i.id} />
              ))}
              <More
                items={all}
                hidden={hidden}
                rail={rail}
                actions={actions}
                activeItemId={activeItemId}
                captain={captain}
              />
            </RailReorder>
          </div>
          <OverlayScrollbar scrollRef={ref} />
        </div>
      </nav>
    </TooltipProvider>
  );
}

// Keep Home and recovery settings reachable even without bundled Navigation.
export class LinearRail extends Component<ExperimentalSidebarNavigationProps> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override render(): ReactNode {
    return this.state.failed ? <Recovery /> : <Rail />;
  }
}
function Recovery() {
  const { actions } = useNavigation();
  const navigate = useBbNavigate();
  return (
    <>
      <button
        className="gtd-tile"
        type="button"
        aria-label="Threads"
        onClick={() => actions.goHome()}
      >
        <Icon name="Home" className="size-3.5" />
      </button>
      <button
        className="gtd-tile"
        type="button"
        aria-label="Change navigation provider"
        title="Change navigation provider"
        onClick={() => navigate.experimental_toSettings({ section: "appearance" })}
      >
        <Icon name="Settings" className="size-3.5" />
      </button>
    </>
  );
}
