import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";

/** An attribute the theme selects, kept on a bb container while it holds some content. */
interface CompactMark {
  attribute: string;
  /** Marked as the closest match above each content element. */
  container: string;
  content: string;
}

/**
 * bb's content shell while it shows a plugin's nav panel page.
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
 * Private contracts: `[data-app-content-shell]`, `[data-testid="plugin-panel-body"]`.
 */
const PLUGIN_PAGE: CompactMark = {
  attribute: "data-monokai-plugin-page",
  container: "[data-app-content-shell]",
  content: '[data-testid="plugin-panel-body"]',
};

/**
 * bb's phone right panel while its open tab is a chat, so the theme can draw it
 * as it draws the main chat. bb puts neither the open tab nor its kind on the
 * panel.
 *
 * `[data-thread-window]` is any conversation bb draws. It is missing while one
 * loads and from a side chat with no question yet, so the tabs that hold only a
 * chat are named too: bb's Side chat, Kitchen Sink's Side chats, the Advisor's.
 *
 * Private contracts: `[data-testid="secondary-panel-shelf"]`,
 * `[data-thread-window]`, and that bb mounts only the open tab's content.
 */
const PANEL_CHAT: CompactMark = {
  attribute: "data-monokai-panel-chat",
  container: '[data-testid="secondary-panel-shelf"]',
  content:
    '[data-thread-window], [data-bb-plugin="side-chat"], [data-testid="side-chats-tab"], [data-bb-plugin="scott-advisor"]',
};

const MARKS = [PLUGIN_PAGE, PANEL_CHAT];
const CONTENT = MARKS.map((mark) => mark.content).join(", ");
/** The theme's phone media query. */
const COMPACT = "(max-width: 767px)";

/** The containers that hold some of `mark`'s content. */
function holders(contents: Iterable<Element>, { container, content }: CompactMark): Set<Element> {
  const found = new Set<Element>();
  for (const element of contents) {
    const holder = element.matches(content) ? element.closest(container) : null;
    if (holder) found.add(holder);
  }
  return found;
}

function observeContent(doc: Document): () => void {
  const contents = new Set<Element>();
  const marked = new Map<string, Set<Element>>();

  const reconcile = () => {
    for (const element of contents) if (!element.isConnected) contents.delete(element);
    for (const mark of MARKS) {
      const next = holders(contents, mark);
      for (const element of marked.get(mark.attribute) ?? [])
        if (!next.has(element)) element.removeAttribute(mark.attribute);
      for (const element of next) element.setAttribute(mark.attribute, "");
      marked.set(mark.attribute, next);
    }
  };

  /** Records any content in an added subtree; true when some was new. */
  const collect = (node: Node): boolean => {
    if (!(node instanceof Element)) return false;
    const before = contents.size;
    if (node.matches(CONTENT)) contents.add(node);
    if (node.firstElementChild !== null) {
      for (const element of node.querySelectorAll(CONTENT)) contents.add(element);
    }
    return contents.size !== before;
  };

  // Reads only each record's added nodes. A main chat counts as content, and its timeline
  // removes rows as it streams, so a removal matters only once it took some content away.
  const observer = new MutationObserver((records) => {
    let changed = false;
    for (const record of records)
      for (const node of record.addedNodes) if (collect(node)) changed = true;
    changed ||= [...contents].some((element) => !element.isConnected);
    if (changed) reconcile();
  });

  // One query when observing starts; later work reads only mutation records.
  for (const element of doc.querySelectorAll(CONTENT)) contents.add(element);
  reconcile();
  observer.observe(doc.body, { subtree: true, childList: true });

  return () => {
    observer.disconnect();
    for (const [attribute, elements] of marked)
      for (const element of elements) element.removeAttribute(attribute);
    marked.clear();
    contents.clear();
  };
}

/**
 * Keeps `MARKS` in step with the page. The theme's rules for them apply only at
 * the compact width, so the script observes only there; crossing the breakpoint
 * starts or stops it with the content open.
 */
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
      stop ??= observeContent(doc);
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
