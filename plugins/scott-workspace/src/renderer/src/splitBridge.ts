// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/splitBridge.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// yoji's split view drew two panes; Workspace draws one page, so a live query is the first match inside this plugin's
// page. Scoping to the page keeps it from finding bb's own elements.
export const PAGE_ROOT = '[data-bb-plugin="scott-workspace"]';

/** The first element in the Workspace page matching `selector`. */
export function liveQuery<E extends Element = HTMLElement>(selector: string): E | null {
  return (
    document.querySelector<E>(`${PAGE_ROOT} ${selector}`) ??
    document.querySelector<E>(`${PAGE_ROOT}${selector}`)
  );
}

/**
 * Where yoji's portaled popovers (date picker, quick add, submenus) mount: the page's layer root, so they stay inside
 * the plugin's styles. yoji portaled into document.body.
 */
export const portalRoot = (): HTMLElement =>
  document.querySelector<HTMLElement>(`${PAGE_ROOT} .ws-portals`) ?? document.body;
