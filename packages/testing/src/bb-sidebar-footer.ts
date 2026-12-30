/**
 * bb 0.52.1's sidebar footer row (PluginSidebarFooterItems inside
 * SidebarFooter), reduced by hand from bb's source to its nesting, the hooks
 * scripts and themes select, and what its layout classes do. It lives outside
 * every plugin root, because the plugin builder emits CSS for any Tailwind
 * class it finds under one.
 */
export interface BbFooterItem {
  /** bb's `data-footer-item`, such as `builtin:settings` or `plugin:<id>/<item>`. */
  key: string;
  /** What the item's registered icon component renders. */
  icon: string;
}

/** The nav rail beside the sidebar body. `body` is the whole sidebar's width in px. */
export function bbSidebarFooter(sidebarWidth: number): string {
  return `
    <div data-sidebar="panel" style="width: ${sidebarWidth}px">
      <div class="grid">
        <div class="rail" data-sidebar-navigation-placement="rail"></div>
        <div data-testid="nav-rail-sidebar-body" class="col-2 row-1"></div>
        <div class="col-1 row-2 rail"></div>
        <div data-testid="sidebar-footer-body" class="col-2 row-2 min-w-0">
          <div data-sidebar="footer">
            <ul data-sidebar="menu">
              <li data-sidebar="menu-item" class="fill"><ul data-sidebar="menu" id="items"></ul></li>
              <li data-sidebar="menu-item" id="updates-badge"><button data-sidebar="menu-button"></button></li>
            </ul>
          </div>
        </div>
      </div>
    </div>`;
}

/**
 * bb's own rule for how many items fit, run until it settles, as its resize
 * observer does. Self-contained, for `page.evaluate`. Throws when the count
 * never settles, which on screen is an item that flickers in and out.
 */
export function layOutBbFooter(items: BbFooterItem[]): string[] {
  const row = document.querySelector<HTMLElement>("#items")!;
  const cell = (key: string | null, id: string, icon: string) =>
    `<li data-sidebar="menu-item" ${key ? `data-footer-item="${key}"` : ""} class="cell">
      <button data-sidebar="menu-button" id="${id}"><span data-icon-root="" aria-hidden="true">${icon}</span><span class="sr-only">Label</span></button>
    </li>`;
  let shown: BbFooterItem[] = [];
  for (let pass = 0; pass < 6; pass++) {
    row.innerHTML =
      shown.map((item, index) => cell(item.key, `item-${index}`, item.icon)).join("") +
      cell(null, "more", "<svg></svg>");
    const gap = Number.parseFloat(getComputedStyle(row).columnGap) || 0;
    const control = document.querySelector("#more")!.getBoundingClientRect().width;
    const width = row.getBoundingClientRect().width;
    const capacity = Math.max(0, Math.floor((width + gap) / (control + gap)) - 1);
    const next = items.slice(0, capacity);
    if (pass > 0 && next.length === shown.length) return shown.map((item) => item.key);
    shown = next;
  }
  throw new Error("bb's footer never settles: an item comes and goes");
}

/** bb's rules for those parts, in its cascade layers. */
export const BB_SIDEBAR_FOOTER_CSS = `
  @layer base, utilities;
  @layer base {
    :root {
      --bb-title-bar-control-size: 28px; --bb-frame-footer-inset: 9px;
      --bb-sidebar-control-size: 28px; --bb-sidebar-rail-padding: 10px;
    }
    @media (max-width: 767px) { :root { --bb-sidebar-control-size: 36px; --bb-sidebar-rail-padding: 12px; } }
    *, ::before, ::after { box-sizing: border-box; }
    body, ul, li { margin: 0; padding: 0; list-style: none; }
    button { border: 0; background: none; font: inherit; }
    svg { display: block; width: 100%; height: 100%; }
  }
  @layer utilities {
    .grid { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) auto; height: 400px; }
    .rail { width: calc(var(--bb-sidebar-control-size) + 2 * var(--bb-sidebar-rail-padding)); }
    .col-1 { grid-column-start: 1; } .col-2 { grid-column-start: 2; }
    .row-1 { grid-row-start: 1; } .row-2 { grid-row-start: 2; }
    .min-w-0 { min-width: 0; }
    [data-sidebar="footer"] { display: flex; flex-direction: column; justify-content: center; width: 100%; height: 48px; padding: 0 8px 0 11px; }
    [data-sidebar="menu"] { display: flex; width: 100%; min-width: 0; align-items: center; gap: 4px; }
    [data-sidebar="menu-item"] { position: relative; }
    .fill { flex: 1; min-width: 32px; }
    .cell { flex-shrink: 0; min-width: 0; }
    [data-sidebar="menu-button"] { display: flex; width: 32px; height: 28px; align-items: center; justify-content: center; gap: 8px; overflow: hidden; padding: 0; font-size: 13px; }
    [data-sidebar="menu-button"] > [data-icon-root] { display: inline-flex; flex-shrink: 0; width: 16px; height: 16px; opacity: 0.8; }
    .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
    @media (pointer: fine) {
      [data-sidebar="footer"] [data-sidebar="menu"] { gap: 2px; }
      [data-sidebar="footer"] [data-sidebar="menu-button"] { width: 28px; height: 28px; }
    }
    @media (max-width: 767px) and (pointer: coarse) {
      [data-sidebar="menu-button"] { width: 36px; height: 36px; }
      [data-sidebar="menu-button"] > [data-icon-root] { width: 20px; height: 20px; }
    }
  }
`;
