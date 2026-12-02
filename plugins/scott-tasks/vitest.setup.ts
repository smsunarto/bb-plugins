import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import { configure } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import { resetTasksDataForTest } from "./shell/testing.js";

if (typeof window !== "undefined") installTestPluginRuntime();

configure({ asyncUtilTimeout: 8_000 });

// bb provides sonner to plugin apps and renders its toasts in the page. This stands in for
// bb's toaster, so a test reads a toast's text from the document as a user would. A test
// file's own vi.mock("sonner") replaces it.
vi.mock("sonner", () => {
  const show = (message: unknown) => {
    if (typeof document === "undefined") return;
    const node = document.createElement("div");
    node.dataset.testHostToast = "";
    node.textContent = String(message);
    document.body.append(node);
  };
  const toast = Object.assign(vi.fn(show), {
    error: vi.fn(show),
    success: vi.fn(show),
    warning: vi.fn(show),
    message: vi.fn(show),
    dismiss: vi.fn(),
  });
  return { toast };
});

afterEach(() => {
  if (typeof document === "undefined") return;
  for (const node of document.querySelectorAll("[data-test-host-toast]")) node.remove();
});

if (typeof Element !== "undefined" && !Element.prototype.scrollIntoView) {
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    value: () => {},
  });
}

if (typeof window !== "undefined" && !window.matchMedia) {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string): MediaQueryList =>
      ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }) as unknown as MediaQueryList,
  });
}

beforeEach(() => {
  if (typeof window !== "undefined") window.localStorage.clear();
});

// The Tasks cache outlives a mount by design; tests start from a cold one.
afterEach(resetTasksDataForTest);
