import { RailMenuContent } from "./rail-menu";
import { Component, memo, useMemo, useId, useRef, type ReactNode } from "react";
import {
  experimental_useSidebarNavigation as useNavigation,
  experimental_useSidebarNavigationSplit as useSplit,
  experimental_SidebarNavigationIcon as NavigationIcon,
  experimental_useServers as useServers,
  useBbNavigate,
  useSettings,
  type ExperimentalSidebarNavigationItem as Item,
  type ExperimentalSidebarNavigationActions as Actions,
  type ExperimentalSidebarNavigationProps,
} from "@get-bb/plugin-sdk/app";
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
} from "@bb-plugins/ui/dropdown-menu";
import { TooltipProvider, Tooltip, TooltipTrigger, TooltipContent } from "@bb-plugins/ui/tooltip";
import { Icon } from "../hugeicon";
import { OverlayScrollbar } from "../inbox/overlay-scrollbar";
import {
  useNextCount,
  openNewCaptain,
  useHasSidebarActions,
} from "../../lib/sidebar-actions-bridge";
import { useCaptainAvailability } from "../../hooks/use-captain";
import { defaults, onRail } from "./rail-header";
import { moreSummary, navigationLabel } from "./navigation-label";

const Destination = memo(function Destination({
  item,
  actions,
  active,
}: {
  item: Item;
  actions: Actions;
  active: boolean;
}) {
  const { splitProps } = useSplit(item.id);
  const name = navigationLabel(item);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          {...splitProps}
          className="gtd-tile"
          data-sidebar-navigation-item={item.id}
          aria-current={active ? "page" : undefined}
          aria-label={name}
          aria-keyshortcuts={item.shortcut?.ariaKeyShortcuts}
          disabled={item.isDisabled}
          aria-busy={item.isLoading || undefined}
          onClick={(e) =>
            actions.activate(item.id, { target: e.ctrlKey || e.metaKey ? "tab" : "current" })
          }
          onAuxClick={(e) => {
            if (e.button === 1) actions.activate(item.id, { target: "tab" });
          }}
        >
          <NavigationIcon icon={item.icon} className="size-3.5" />
          {item.badge && <span className="gtd-dot" data-tone={item.badge.tone} aria-hidden />}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">
        <span className="truncate">{name}</span>
      </TooltipContent>
    </Tooltip>
  );
});
function ServerMenu() {
  const servers = useServers();
  const navigate = useBbNavigate();
  const host = servers?.servers.find((s) => s.active)?.name || window.location.hostname || "bb";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="gtd-tile" aria-label={"Server · " + host} title={host}>
          <span className="flex size-5 items-center justify-center rounded-md bg-sidebar-accent text-xs font-medium uppercase">
            {Array.from(host)[0]}
          </span>
        </button>
      </DropdownMenuTrigger>
      <RailMenuContent side="right" align="start" mobileTitle="Server" className="gtd-rail-menu">
        {servers?.servers.length ? (
          servers.servers.map((s) => (
            <DropdownMenuItem
              key={s.id}
              disabled={s.active}
              onSelect={() => servers.switchTo(s.id)}
            >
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
        <DropdownMenuItem
          onSelect={() => navigate.experimental_toSettings({ section: "machines" })}
        >
          Machines
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => navigate.experimental_toSettings({ section: "general" })}>
          Settings
        </DropdownMenuItem>
      </RailMenuContent>
    </DropdownMenu>
  );
}
const More = memo(function More({
  items,
  actions,
  activeItemId,
}: {
  items: Item[];
  actions: Actions;
  activeItemId: string | null;
}) {
  const { available: captain } = useCaptainAvailability();
  const mounted = useHasSidebarActions();
  const navigate = useBbNavigate();
  const { title, tone } = moreSummary(items);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="gtd-tile"
          aria-current={items.some((i) => i.id === activeItemId) ? "page" : undefined}
          title={title}
          aria-label={title}
        >
          <Icon name="MoreHorizontal" className="size-3.5" />
          {tone && <span className="gtd-dot" data-tone={tone} aria-hidden />}
        </button>
      </DropdownMenuTrigger>
      <RailMenuContent
        side="right"
        align="start"
        mobileTitle="More"
        className="gtd-rail-menu min-w-52"
      >
        {items.map((item) => (
          <DropdownMenuItem
            key={item.id}
            aria-label={navigationLabel(item)}
            aria-current={item.id === activeItemId ? "page" : undefined}
            aria-keyshortcuts={item.shortcut?.ariaKeyShortcuts}
            textValue={item.label}
            disabled={item.isDisabled}
            aria-busy={item.isLoading || undefined}
            onSelect={() => actions.activate(item.id, { target: "current" })}
          >
            <NavigationIcon icon={item.icon} className="size-3.5 shrink-0" />
            <span className="max-w-52 truncate" title={navigationLabel(item)}>
              {item.label}
            </span>
            {item.badge && (
              <span
                className="gtd-menu-dot size-1.5 shrink-0 rounded-full bg-primary"
                data-tone={item.badge.tone}
                aria-hidden
              />
            )}
            {item.shortcut && (
              <span className="ml-auto shrink-0 text-xs whitespace-nowrap">
                {item.shortcut.label}
              </span>
            )}
          </DropdownMenuItem>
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
      </RailMenuContent>
    </DropdownMenu>
  );
});
function Home({ actions, isHomeActive }: { actions: Actions; isHomeActive: boolean }) {
  const count = useNextCount();
  const homeLabel = useId();
  const home = count ? "Threads · " + count + " Next Action" : "Threads";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          // Vimium locates Home by the same rail and label as bundled Navigation.
          className="gtd-tile"
          aria-label="Home"
          aria-labelledby={homeLabel}
          aria-current={isHomeActive ? "page" : undefined}
          onClick={(e) => actions.goHome({ target: e.ctrlKey || e.metaKey ? "tab" : "current" })}
        >
          <span id={homeLabel} className="sr-only">
            {home}
          </span>
          <Icon name="Home" className="size-3.5" />
          {count > 0 && <span className="gtd-dot" />}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">{home}</TooltipContent>
    </Tooltip>
  );
}
function Rail() {
  const { items, actions, activeItemId, isHomeActive } = useNavigation();
  const { values } = useSettings();
  const { shown, hidden } = useMemo(() => {
    const shown: Item[] = [];
    const hidden: Item[] = [];
    for (const item of items) {
      if (item.action.kind === "new-thread") continue;
      if (onRail(item, values?.railVisibility)) shown.push(item);
      else hidden.push(item);
    }
    const rank = (i: Item) => (defaults.includes(i.id) ? defaults.indexOf(i.id) : 1.5);
    shown.sort((a, b) => rank(a) - rank(b));
    return { shown, hidden };
  }, [items, values?.railVisibility]);
  const ref = useRef<HTMLDivElement>(null);
  return (
    <TooltipProvider>
      <nav
        aria-label="Navigation"
        data-testid="app-nav-rail"
        className="flex min-h-0 w-full flex-1 flex-col items-center gap-1.5 pb-2"
      >
        <div className="relative min-h-0 w-full flex-1">
          <div ref={ref} className="gtd-rail-scroll">
            <div className="flex flex-col items-center gap-1.5 py-0.5">
              <ServerMenu />
              <Home actions={actions} isHomeActive={isHomeActive} />
              {shown.map((i) => (
                <Destination key={i.id} item={i} actions={actions} active={activeItemId === i.id} />
              ))}
              <More items={hidden} actions={actions} activeItemId={activeItemId} />
            </div>
          </div>
          <OverlayScrollbar scrollRef={ref} />
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className="gtd-tile gtd-round" type="button" title="Help" aria-label="Help">
              ?
            </button>
          </DropdownMenuTrigger>
          <RailMenuContent side="right" align="end" mobileTitle="Help" className="gtd-rail-menu">
            <DropdownMenuItem
              onSelect={() =>
                window.open(
                  "https://github.com/get-bb/bb/blob/main/packages/templates/src/templates/bb-guide-overview.md",
                  "_blank",
                  "noopener",
                )
              }
            >
              bb guide
            </DropdownMenuItem>
            <DropdownMenuItem
              onSelect={() => window.open("https://getbb.app/changelog", "_blank", "noopener")}
            >
              Changelog
            </DropdownMenuItem>
          </RailMenuContent>
        </DropdownMenu>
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
