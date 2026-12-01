import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";

/**
 * Marks bb's content shell with `data-monokai-plugin-page` while it shows a
 * plugin's nav panel page.
 *
 * bb pads the content shell by the home indicator's safe area
 * (`--bb-content-bottom-inset`). Its own pages pull their root into that
 * padding and pad their scroll end, but a plugin page sits in wrappers that
 * clip it above the strip, and bb marks no route on the page. While the mark is
 * present the theme moves the shell's bottom padding onto
 * `[data-testid="plugin-panel-body"]` and publishes it as
 * `--plugin-page-bottom-inset`, so a page that opts in runs to the screen's
 * edge and one that does not keeps clearing the indicator.
 *
 * The theme's rules apply only at the compact width, so the script observes
 * only there; crossing the breakpoint starts or stops it with a page open.
 *
 * Private contracts: `[data-app-content-shell]`, `[data-testid="plugin-panel-body"]`.
 */
const BODY = '[data-testid="plugin-panel-body"]';
const SHELL = "[data-app-content-shell]";
const ATTRIBUTE = "data-monokai-plugin-page";
/** The theme's phone media query. */
const COMPACT = "(max-width: 767px)";

function observePluginPages(doc: Document): () => void {
  const bodies = new Set<Element>();
  const marked = new Set<Element>();

  const reconcile = () => {
    const shells = new Set<Element>();
    for (const body of bodies) {
      if (!body.isConnected) {
        bodies.delete(body);
        continue;
      }
      const shell = body.closest(SHELL);
      if (shell) shells.add(shell);
    }
    for (const shell of marked) {
      if (shells.has(shell)) continue;
      shell.removeAttribute(ATTRIBUTE);
      marked.delete(shell);
    }
    for (const shell of shells) {
      if (marked.has(shell)) continue;
      shell.setAttribute(ATTRIBUTE, "");
      marked.add(shell);
    }
  };

  /** Records any page body in an added subtree; true when one was new. */
  const collect = (node: Node): boolean => {
    if (!(node instanceof Element)) return false;
    const before = bodies.size;
    if (node.matches(BODY)) bodies.add(node);
    else if (node.firstElementChild !== null) {
      for (const body of node.querySelectorAll(BODY)) bodies.add(body);
    }
    return bodies.size !== before;
  };

  // Reads only each record's added nodes; a removal matters only while a page shows.
  const observer = new MutationObserver((records) => {
    let changed = false;
    for (const record of records) {
      if (record.removedNodes.length > 0 && bodies.size > 0) changed = true;
      for (const node of record.addedNodes) if (collect(node)) changed = true;
    }
    if (changed) reconcile();
  });

  // One query when observing starts; later work reads only mutation records.
  for (const body of doc.querySelectorAll(BODY)) bodies.add(body);
  reconcile();
  observer.observe(doc.body, { subtree: true, childList: true });

  return () => {
    observer.disconnect();
    for (const shell of marked) shell.removeAttribute(ATTRIBUTE);
    marked.clear();
    bodies.clear();
  };
}

export function mountPluginPageMarker({
  signal,
  document: doc = document,
}: Pick<PluginContentScriptContext, "signal"> & { document?: Document }) {
  const view = doc.defaultView;
  if (signal.aborted || view === null) return () => {};
  const media = view.matchMedia(COMPACT);
  let stop: (() => void) | undefined;
  const syncViewport = () => {
    if (media.matches) {
      stop ??= observePluginPages(doc);
      return;
    }
    stop?.();
    stop = undefined;
  };

  syncViewport();
  media.addEventListener("change", syncViewport);
  const dispose = () => {
    media.removeEventListener("change", syncViewport);
    signal.removeEventListener("abort", dispose);
    stop?.();
    stop = undefined;
  };
  signal.addEventListener("abort", dispose, { once: true });
  return dispose;
}
