// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useWidth } from "../components/data/chartKit";

const observers: ObservedSize[] = [];
class ObservedSize implements ResizeObserver {
  target: Element | null = null;
  constructor(readonly callback: ResizeObserverCallback) {
    observers.push(this);
  }
  observe(target: Element) {
    this.target = target;
  }
  unobserve() {}
  disconnect() {}
  emit(width: number, height: number) {
    if (this.target === null) throw new Error("Not observing");
    const size = { inlineSize: width, blockSize: height };
    this.callback(
      [
        {
          target: this.target,
          contentRect: new DOMRect(0, 0, width, height),
          borderBoxSize: [size],
          contentBoxSize: [size],
          devicePixelContentBoxSize: [size],
        },
      ],
      this,
    );
  }
}
let container: HTMLDivElement;
let root: Root;
const resize = (width: number, height: number) => act(() => observers.at(-1)!.emit(width, height));
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", ObservedSize);
  observers.length = 0;
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => {
    throw new Error("Forced geometry read");
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("measures a chart frame that appears later without reading clientWidth on mount", () => {
  function ChartFrame({ visible }: { visible: boolean }) {
    const [ref, width] = useWidth<HTMLDivElement>();
    return (
      <section>
        <output>{width}</output>
        {visible ? <div ref={ref}>Chart</div> : null}
      </section>
    );
  }
  const read = vi.spyOn(Element.prototype, "clientWidth", "get").mockImplementation(() => {
    throw new Error("Forced chart layout");
  });
  act(() => root.render(<ChartFrame visible={false} />));
  act(() => root.render(<ChartFrame visible />));
  expect(container.querySelector("output")?.textContent).toBe("0");
  resize(320, 180);
  expect(container.querySelector("output")?.textContent).toBe("320");
  expect(read).not.toHaveBeenCalled();
});
