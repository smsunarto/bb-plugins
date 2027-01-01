import { vi } from "vite-plus/test";

/** The parts of a page jsdom leaves out, answering nothing. Undo with `vi.unstubAllGlobals`. */
export function stubPage() {
  class Observer {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", Observer);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  Object.defineProperty(Element.prototype, "animate", {
    configurable: true,
    value: () => ({ cancel() {}, finished: Promise.resolve() }),
  });
}
