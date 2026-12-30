// Keep bb's floating sidebar toggle out of the phone navigation.
const NAVIGATION = '[data-sidebar="panel"][data-vaul-drawer-direction]:has([data-gtd-phone-nav])';
const OPEN_DRAWER = '[data-sidebar="inset"][data-sidebar-shelf="open"]';
const TOGGLE = `${NAVIGATION} ~ ${OPEN_DRAWER} ~ [data-testid="app-sidebar-trigger-overlay"]`;

const RULES = `
  ${TOGGLE} {
    left: min(calc(var(--sidebar-width-mobile) + 4px), calc(100vw - 48px));
    padding-inline: 0;
  }
  ${TOGGLE} > [data-sidebar="trigger"] {
    min-width: 44px;
    min-height: 44px;
  }
`;

const drawer = '[data-sidebar="panel"][data-vaul-drawer-direction]';
const reserve = `${drawer} [data-testid="app-sidebar-top-reserve-row"]`;
const navigationRail = `[data-sidebar-navigation-placement="rail"]:has([data-bb-plugin="gtd-sidebar"] > [data-testid="app-nav-rail"])`;
const rail = `${drawer} ${navigationRail}`;
// The host owns the recessed backing behind the navigation slot and Settings.
// The SDK has no slot for the host rail inset or the framed wrapper's
// top padding. Share one distance from tile edge to content across both slots.
const body = `${navigationRail} + [data-testid="nav-rail-sidebar-body"]`;
const railSurface = `
  ${body} {
    --gtd-rail-gap: 16px;
    --gtd-rail-gutter: 8px;
    --sidebar-content-start: calc(var(--gtd-rail-gap) - var(--gtd-rail-gutter) - var(--gtd-frame-edge, 0px));
  }
  [data-framed] ${body} { --gtd-frame-edge: 1px; }
  [data-framed] ${navigationRail} > div:has(> [data-bb-plugin="gtd-sidebar"]) {
    padding-top: calc((var(--bb-app-chrome-row-height) - 32px) / 2 - 4px);
  }
  @media (pointer: coarse), (max-width: 767px) {
    ${body} { --gtd-rail-gutter: 2px; }
  }
  @media (pointer: coarse) {
    [data-framed] ${navigationRail} > div:has(> [data-bb-plugin="gtd-sidebar"]) { padding-top: 0; }
  }
  ${navigationRail},
  ${navigationRail} + [data-testid="nav-rail-sidebar-body"] + div {
    background-color: var(--sidebar);
  }
`;
const header = `${reserve}:has(> [data-sidebar-header-slot] > [data-bb-plugin="gtd-sidebar"])`;

// Beside the rail, whichever sidebar is open: another plugin's list starts where this one does.
// bb's own sidebar has "app-sidebar-…", a plugin page's has "plugin-sidebar-…".
const railReserve = `${drawer}:has([data-bb-plugin="gtd-sidebar"] > [data-testid="app-nav-rail"]) [data-testid$="sidebar-top-reserve-row"]`;

// Match Monokai's touch rail and native history gestures in every theme.
// The Settings cell shares the rail's grid track and must use the same width.
const touchDrawer = `
  @media (pointer: coarse) {
    ${railReserve} button[aria-label="Go back"],
    ${railReserve} button[aria-label="Go forward"] { display: none; }
    ${railReserve} { height: auto; min-height: 0; }
    ${rail},
    ${rail} + [data-testid="nav-rail-sidebar-body"] + div {
      --bb-sidebar-control-size: 44px;
      --bb-sidebar-rail-padding: 2px;
    }
  }
`;

// workaround:gtd-sidebar/compact-chrome begin
// The SDK supplies the rail and header contents but not their reserves.
const slot = '[data-sidebar-header-slot]:has(> [data-bb-plugin="gtd-sidebar"])';
// Once the reserve is gone the floating opener would intercept Home, so it
// hides while the dark drawer is open. Closing restores the host control.
const compactChrome = `
  ${drawer}:has([data-bb-plugin="gtd-sidebar"] > [data-testid="app-nav-rail"]) ~ ${OPEN_DRAWER} ~ [data-testid="app-sidebar-trigger-overlay"] { visibility: hidden; }
  ${header} { height: auto; }
  ${reserve} > ${slot} { min-height: 0; }
  ${rail} > div[aria-hidden="true"]:first-child:empty { display: none; }
`;
// workaround:gtd-sidebar/compact-chrome end

export function mountPhoneDrawerStyle(document: Document, signal: AbortSignal): () => void {
  if (signal.aborted) return () => {};
  const style = document.createElement("style");
  style.setAttribute("data-gtd-phone-drawer-style", "");
  style.textContent = RULES + railSurface + touchDrawer;
  // workaround:gtd-sidebar/compact-chrome begin
  // Compact native Mac windows still need the traffic-light reserve.
  const host = document.defaultView as (Window & { bbDesktop?: { platform?: string } }) | null;
  if (host?.bbDesktop?.platform !== "macos") style.textContent += compactChrome;
  // workaround:gtd-sidebar/compact-chrome end
  document.head.append(style);
  const dispose = () => style.remove();
  signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
