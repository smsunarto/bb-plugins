import { afterEach, describe, expect, jest, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { act, cleanup, render } = await import("@testing-library/react");
const { CompactViewportOverrideProvider } = await import("../src/hooks/use-compact-viewport");
const { Popover, PopoverContent, PopoverTrigger } = await import("../src/popover");

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

function drawer(): HTMLElement {
  const panel = document.querySelector<HTMLElement>("[data-persistent-drawer-content]");
  expect(panel).not.toBeNull();
  return panel!;
}

describe("compact drawer entry", () => {
  // A bottom sheet that drew a short placeholder and then its body grew upward after it was on
  // screen (BBP-246). The body is laid out below the screen before the sheet slides in.
  test("lays its body out below the screen, then slides in at its final height", () => {
    jest.useFakeTimers();
    render(
      <CompactViewportOverrideProvider isCompactViewport>
        <Popover open>
          <PopoverTrigger>Status</PopoverTrigger>
          <PopoverContent>
            <p>Backlog</p>
            <p>In Review</p>
          </PopoverContent>
        </Popover>
      </CompactViewportOverrideProvider>,
    );

    const panel = drawer();
    expect(panel.textContent).toContain("In Review");
    expect(panel.querySelector("[data-responsive-drawer-placeholder]")).toBeNull();
    expect(panel.style.transform).toBe("translate3d(0px, 100%, 0px)");
    expect(panel.getAttribute("data-state")).toBe("open");

    act(() => void jest.advanceTimersByTime(200));
    expect(drawer().style.transform).toBe("translate3d(0px, 0px, 0px)");
  });
});
