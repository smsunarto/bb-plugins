/**
 * Shared jsdom shims for Source Control UI tests.
 * Pierre's diff element adopts constructed stylesheets and watches its own
 * size; review page picks scroll elements into view. jsdom lacks all three.
 */

class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

export function installJsdomShims(options: { resizeObserver?: boolean } = {}): void {
  const sheet = CSSStyleSheet.prototype as unknown as { replaceSync?: (text: string) => void };
  sheet.replaceSync ??= () => {};
  if (options.resizeObserver !== false) {
    globalThis.ResizeObserver ??= NoopResizeObserver as unknown as typeof ResizeObserver;
  }
  Element.prototype.scrollTo ??= function (
    this: Element,
    first?: ScrollToOptions | number,
    y?: number,
  ) {
    if (typeof first === "number") {
      this.scrollTop = y ?? 0;
    } else if (first && typeof first.top === "number") {
      this.scrollTop = first.top;
    }
  };
  Element.prototype.scrollIntoView ??= () => {};
}

export function stubMatchMedia(matches: (query: string) => boolean): () => void {
  const saved = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: matches(query),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
  return () => {
    window.matchMedia = saved;
  };
}
