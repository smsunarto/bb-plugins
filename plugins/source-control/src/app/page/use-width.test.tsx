// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { StrictMode, useRef, useState, type RefObject } from "react";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { useWidth } from "./hooks.ts";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("useWidth follows the element when it is replaced, and lets go of the old one", () => {
  const watching = new Set<Element>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private readonly elements: Element[] = [];
      observe(element: Element) {
        this.elements.push(element);
        watching.add(element);
      }
      unobserve(element: Element) {
        watching.delete(element);
      }
      disconnect() {
        for (const element of this.elements) watching.delete(element);
      }
    },
  );
  function Box() {
    const ref = useRef<HTMLElement>(null);
    const [which, setWhich] = useState("first");
    useWidth(ref, true);
    return which === "first" ? (
      <button
        type="button"
        ref={ref as RefObject<HTMLButtonElement>}
        id="first"
        onClick={() => setWhich("second")}
      >
        Swap
      </button>
    ) : (
      <section ref={ref} id="second" />
    );
  }
  render(
    <StrictMode>
      <Box />
    </StrictMode>,
  );
  expect([...watching].map((element) => element.id)).toEqual(["first"]);
  act(() => document.getElementById("first")!.click());
  expect([...watching].map((element) => element.id)).toEqual(["second"]);
  cleanup();
  expect(watching.size).toBe(0);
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
