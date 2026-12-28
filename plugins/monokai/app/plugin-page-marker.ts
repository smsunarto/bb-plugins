import type { PluginContentScriptContext } from "@get-bb/plugin-sdk/app";
import { COMPACT_VIEWPORT_QUERY } from "@bb-plugins/ui/hooks/use-compact-viewport";

/** An attribute the theme selects, kept on a bb container while it holds some content. */
interface CompactMark {
  attribute: string;
  /** Marked while content sits in it, other than in a `<dialog>` floating over it. */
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
 * A conversation in a dialog over a tab, such as Source Control's Ask box in its
 * Review tab, does not make the tab a chat. That dialog stays mounted once closed.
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

function observeContent(doc: Document): () => void {
  /** The content on the page, and the mark each puts on its container. */
  const held = new Map<Element, { holder: Element; attribute: string }>();

  const collect = (root: Element) => {
    for (const { attribute, container, content } of MARKS) {
      const found = root.matches(content) ? [root] : root.querySelectorAll(content);
      for (const element of found) {
        const holder = element.closest(`dialog, ${container}`);
        if (!holder?.matches(container)) continue;
        held.set(element, { holder, attribute });
        holder.toggleAttribute(attribute, true);
      }
    }
  };

  const release = () => {
    for (const [element, { holder, attribute }] of held) {
      if (element.isConnected) continue;
      held.delete(element);
      const kept = [...held.values()].some(
        (other) => other.holder === holder && other.attribute === attribute,
      );
      holder.toggleAttribute(attribute, kept);
    }
  };

  // A conversation streams rows without pause and holds no other content, so changes inside
  // one are skipped. The rest are tabs and pages coming and going.
  const observer = new MutationObserver((records) => {
    const outside = records.filter(
      ({ target }) => !(target as Element).closest("[data-thread-window]"),
    );
    for (const { addedNodes } of outside)
      for (const node of addedNodes) if (node instanceof Element) collect(node);
    if (outside.some(({ removedNodes }) => removedNodes.length > 0)) release();
  });

  // One query per mark when observing starts; later work reads only mutation records.
  collect(doc.body);
  observer.observe(doc.body, { subtree: true, childList: true });

  return () => {
    observer.disconnect();
    for (const { holder, attribute } of held.values()) holder.removeAttribute(attribute);
    held.clear();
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
  const media = view.matchMedia(COMPACT_VIEWPORT_QUERY);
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
