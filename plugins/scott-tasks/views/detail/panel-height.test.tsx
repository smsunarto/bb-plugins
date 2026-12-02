// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { PANEL_HEIGHT_VAR, usePanelHeightVar } from "./panel-height.js";

// BBP-246 round 4: a long draft grew the pinned composer past the panel and covered the task. The
// composer's draft is capped against the height of the panel the page scrolls in, which this
// hook keeps on the page as a CSS length.
let observed: Element | undefined;
let notify: ((height: number) => void) | undefined;
const disconnect = vi.fn();
vi.stubGlobal(
  "ResizeObserver",
  class {
    constructor(callback: ResizeObserverCallback) {
      notify = (height) =>
        callback([{ contentRect: { height } } as ResizeObserverEntry], this as never);
    }
    observe(target: Element) {
      observed = target;
    }
    disconnect = disconnect;
  },
);

afterEach(cleanup);

function Page() {
  const ref = useRef<HTMLDivElement>(null);
  usePanelHeightVar(ref);
  return <div ref={ref} data-testid="page" />;
}

it("sets the scrolling panel's height on the page and clears it on unmount", () => {
  const { getByTestId, unmount } = render(
    <div data-testid="panel" style={{ overflowY: "auto" }}>
      <div>
        <Page />
      </div>
    </div>,
  );
  expect(observed).toBe(getByTestId("panel"));
  notify!(748);
  const page = getByTestId("page");
  expect(page.style.getPropertyValue(PANEL_HEIGHT_VAR)).toBe("748px");
  notify!(500);
  expect(page.style.getPropertyValue(PANEL_HEIGHT_VAR)).toBe("500px");
  unmount();
  expect(disconnect).toHaveBeenCalled();
});
