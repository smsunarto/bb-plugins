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

// workaround:gtd-sidebar/compact-chrome begin
// The SDK supplies the rail and header contents but not their reserves.
// Fit real history controls, if visible, and leave the drawer safe area alone.
const drawer = '[data-sidebar="panel"][data-vaul-drawer-direction]';
const reserve = `${drawer} [data-testid="app-sidebar-top-reserve-row"]`;
const slot = '[data-sidebar-header-slot]:has(> [data-bb-plugin="gtd-sidebar"])';
const compactChrome = `
  ${reserve}:has(> [data-sidebar-header-slot] > [data-bb-plugin="gtd-sidebar"]) { height: auto; }
  ${reserve} > ${slot} { min-height: 0; }
  ${drawer} [data-sidebar-navigation-placement="rail"]:has([data-bb-plugin="gtd-sidebar"] > [data-testid="app-nav-rail"])
    > div[aria-hidden="true"]:first-child:empty { display: none; }
`;
// workaround:gtd-sidebar/compact-chrome end

export function mountPhoneDrawerStyle(document: Document, signal: AbortSignal): () => void {
  if (signal.aborted) return () => {};
  const style = document.createElement("style");
  style.setAttribute("data-gtd-phone-drawer-style", "");
  style.textContent = RULES;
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
