// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { useRef, type ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { useCodeHeight } from "./codeHeight";

declare const jsdom: { window: Window & typeof globalThis };

function Body({ children, holdHeight }: { children: ReactNode; holdHeight?: () => () => void }) {
  const body = useRef<HTMLDivElement>(null);
  useCodeHeight(body, 2, holdHeight);
  return (
    <div ref={body} data-testid="body">
      {children}
    </div>
  );
}

beforeAll(() => {
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
  localStorage.setItem(
    "bb.genui.codeHeights",
    JSON.stringify([
      [1, 50],
      [2, 68],
    ]),
  );
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(cleanup);

describe("useCodeHeight", () => {
  it("releases the block once when highlighting finishes or the frame is removed", async () => {
    const release = vi.fn();
    const hold = vi.fn(() => release);
    const loading = (
      <Body holdHeight={hold}>
        <div className="bb-motion-pulse" />
      </Body>
    );
    const frame = render(loading);
    expect(hold).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    frame.rerender(
      <Body holdHeight={hold}>
        <pre>Ready</pre>
      </Body>,
    );
    await Promise.resolve();
    expect(release).toHaveBeenCalledTimes(1);
    frame.unmount();
    expect(release).toHaveBeenCalledTimes(1);
    render(loading).unmount();
    expect(release).toHaveBeenCalledTimes(2);
  });

  // bb 0.51's Skeleton pulses with `animate-pulse`; 0.52's with `bb-motion-pulse` (useActivityMotion).
  it.each(["animate-pulse", "bb-motion-pulse"])(
    "holds the drawn height while a %s skeleton shows",
    (pulse) => {
      const { getByTestId } = render(
        <Body>
          <div className={pulse} />
        </Body>,
      );
      expect(getByTestId("body").style.height).toBe("68px");
    },
  );

  it("holds nothing once the code is drawn", () => {
    const { getByTestId } = render(
      <Body>
        <pre>code</pre>
      </Body>,
    );
    expect(getByTestId("body").style.height).toBe("");
  });
});
