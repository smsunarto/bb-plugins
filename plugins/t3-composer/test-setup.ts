/// <reference types="vitest/jsdom" />
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { afterAll, vi } from "vitest";

installTestPluginRuntime();

// tiptap destroys an unmounted editor from a 1 ms timer, which needs `document`. Without this,
// vitest can remove the page first. Node runs timers of one duration in the order they were set,
// so by the time this one fires, those have. Hooks run last-registered first, so this one runs
// after a file's own cleanup. The timer is taken here because a test may leave fake ones behind.
const setRealTimeout = globalThis.setTimeout;
afterAll(() => new Promise<void>((resolve) => void setRealTimeout(resolve, 1)));

if (typeof window !== "undefined" && !window.ResizeObserver) {
  window.ResizeObserver = class ResizeObserverPolyfill {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}

if (typeof Element !== "undefined" && typeof Element.prototype.getClientRects !== "function") {
  Object.defineProperty(Element.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
}

if (
  typeof Element !== "undefined" &&
  typeof Element.prototype.getBoundingClientRect !== "function"
) {
  Object.defineProperty(Element.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(0, 0, 0, 0),
  });
}

if (typeof Text !== "undefined" && !("getClientRects" in Text.prototype)) {
  Object.defineProperty(Text.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
}

if (typeof Text !== "undefined" && !("getBoundingClientRect" in Text.prototype)) {
  Object.defineProperty(Text.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(0, 0, 0, 0),
  });
}

if (typeof Range !== "undefined" && typeof Range.prototype.getClientRects !== "function") {
  Object.defineProperty(Range.prototype, "getClientRects", {
    configurable: true,
    value: () => [],
  });
}

if (typeof Range !== "undefined" && typeof Range.prototype.getBoundingClientRect !== "function") {
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => new DOMRect(0, 0, 0, 0),
  });
}

if (typeof document !== "undefined" && typeof document.elementFromPoint !== "function") {
  document.elementFromPoint = function elementFromPointPolyfill() {
    return document.body;
  };
}

if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: () => {},
  });
}

// jsdom has no PointerEvent, so fireEvent would drop pointerType and pointerId. Assigned
// directly, not with vi.stubGlobal, so a file's vi.unstubAllGlobals() keeps it.
if (typeof window !== "undefined" && typeof window.PointerEvent !== "function") {
  class PointerEventPolyfill extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    readonly isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "";
      this.isPrimary = init.isPrimary ?? false;
    }
  }
  Reflect.set(window, "PointerEvent", PointerEventPolyfill);
}

/** A phone: coarse pointer, within the 767px compact breakpoint. */
export const PHONE_MEDIA = (query: string) =>
  query === "(pointer: coarse)" || query === "(max-width: 767px)";
/** A tablet: coarse pointer, above the compact breakpoint. */
export const TABLET_MEDIA = (query: string) => query === "(pointer: coarse)";
/** A desktop: fine pointer, wide. */
export const DESKTOP_MEDIA = () => false;

/** Answer `matchMedia` queries with `matches`; vi.unstubAllGlobals() undoes it. */
export function stubMatchMedia(matches: (query: string) => boolean) {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: matches(query),
        media: query,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
      }) as unknown as MediaQueryList,
  );
}
