const isStylesheetNode = (node: Node): boolean => {
  if (!(node instanceof Element)) return false;
  const tag = node.tagName;
  if (tag === "STYLE") return true;
  return tag === "LINK" && (node.getAttribute("rel") ?? "").toLowerCase().includes("stylesheet");
};

const isThemeMutation = (doc: Document, mutation: MutationRecord): boolean => {
  if (mutation.target === doc.documentElement) {
    return mutation.type === "attributes" || mutation.type === undefined;
  }
  if (mutation.type === "characterData") {
    return mutation.target.parentElement?.tagName === "STYLE";
  }
  if (mutation.type === "childList") {
    if (mutation.target instanceof Element && mutation.target.tagName === "STYLE") return true;
    for (const node of mutation.addedNodes) {
      if (isStylesheetNode(node)) return true;
    }
    for (const node of mutation.removedNodes) {
      if (isStylesheetNode(node)) return true;
    }
  }
  return false;
};

export const isMonokaiActive = (): boolean =>
  getComputedStyle(document.documentElement).getPropertyValue("--bb-monokai-active").trim() === "1";

interface SharedThemeWatcher {
  listeners: Set<() => void>;
  dispose: () => void;
}

const watchers = new WeakMap<Document, SharedThemeWatcher>();

export function onMonokaiActiveChange(listener: () => void): () => void {
  const doc = document;
  let watcher = watchers.get(doc);
  if (!watcher) {
    const listeners = new Set<() => void>();
    const notify = () => {
      for (const fn of listeners) fn();
    };
    const observer = new MutationObserver((mutations) => {
      if (mutations.some((m) => isThemeMutation(doc, m))) notify();
    });
    observer.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style"],
    });
    observer.observe(doc.head, { childList: true, subtree: true, characterData: true });
    const onLoad = (event: Event) => {
      if (event.target instanceof HTMLLinkElement || event.target instanceof HTMLStyleElement) {
        notify();
      }
    };
    doc.addEventListener("load", onLoad, true);
    watcher = {
      listeners,
      dispose: () => {
        observer.disconnect();
        doc.removeEventListener("load", onLoad, true);
        watchers.delete(doc);
      },
    };
    watchers.set(doc, watcher);
  }
  watcher.listeners.add(listener);
  return () => {
    watcher.listeners.delete(listener);
    if (watcher.listeners.size === 0) watcher.dispose();
  };
}
