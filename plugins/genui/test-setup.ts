import { afterAll, vi } from "vite-plus/test";

// Some browser features are read at module load, before a test can stub them.
if (typeof matchMedia === "undefined") {
  vi.stubGlobal("matchMedia", (media: string): MediaQueryList => ({
    media,
    matches: false,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => true,
  }));
}
if (typeof CSS === "undefined") {
  vi.stubGlobal("CSS", { supports: () => false });
}

// jsdom reports CSS interpolation support but has no layout engine to
// deliver observations. Tests that measure a resize supply their own entries.
if (typeof document !== "undefined") {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
}
afterAll(() => vi.unstubAllGlobals());
