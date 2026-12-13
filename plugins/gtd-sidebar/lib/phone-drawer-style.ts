// Keep bb's floating sidebar toggle out of the phone navigation.
const NAVIGATION = '[data-sidebar="panel"][data-vaul-drawer-direction]:has([data-gtd-phone-nav])';
const OVERLAY = '[data-testid="app-sidebar-trigger-overlay"]';
const TOGGLE = `${NAVIGATION} ~ ${OVERLAY}`;

// Match bb's SidebarInset transition in both directions. Keep the closed
// overlay's inset and padding in layout and subtract them from its travel.
const RULES = `
  @media (prefers-reduced-motion: no-preference) {
    ${TOGGLE} {
      transition: translate 220ms cubic-bezier(0.32, 0.72, 0, 1);
    }
  }
  ${NAVIGATION} ~ [data-sidebar="inset"][data-sidebar-shelf="open"] ~ ${OVERLAY} {
    translate: calc(min(var(--sidebar-width-mobile) + 4px, 100vw - 48px)
      - env(safe-area-inset-left) - var(--bb-sidebar-rail-padding)) 0;
  }
  ${TOGGLE} > [data-sidebar="trigger"] {
    min-width: 44px;
    min-height: 44px;
  }
`;

export function mountPhoneDrawerStyle(document: Document, signal: AbortSignal): () => void {
  if (signal.aborted) return () => {};
  const style = document.createElement("style");
  style.setAttribute("data-gtd-phone-drawer-style", "");
  style.textContent = RULES;
  document.head.append(style);
  const dispose = () => style.remove();
  signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
