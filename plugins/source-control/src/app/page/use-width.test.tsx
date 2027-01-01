// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { useWidth } from "./hooks.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("useWidth ignores 0px ResizeObserver entries from hidden tabs", () => {
  let deliver!: (width: number) => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private readonly cb: ResizeObserverCallback;
      private target: Element | null = null;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(element: Element) {
        this.target = element;
        deliver = (width) =>
          this.cb(
            [{ target: this.target!, contentRect: { width } } as unknown as ResizeObserverEntry],
            this as unknown as ResizeObserver,
          );
      }
      unobserve() {}
      disconnect() {}
    },
  );
  function Box() {
    const ref = useRef<HTMLDivElement>(null);
    const width = useWidth(ref, true);
    return (
      <div ref={ref} data-testid="box">
        {width ?? "pending"}
      </div>
    );
  }
  const view = render(<Box />);
  expect(view.getByTestId("box").textContent).toBe("pending");
  act(() => deliver(1100));
  expect(view.getByTestId("box").textContent).toBe("1100");
  // Tab hides with display:none -> 0px entry must be ignored.
  act(() => deliver(0));
  expect(view.getByTestId("box").textContent).toBe("1100");
  act(() => deliver(720));
  expect(view.getByTestId("box").textContent).toBe("720");
});
