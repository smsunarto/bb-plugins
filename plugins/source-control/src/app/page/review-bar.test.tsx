// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { useReserveSpace, useRevealComposer } from "./review-bar.tsx";

let resize: ((height: number) => void) | null = null;
let observed: { element: Element; options: ResizeObserverOptions | undefined }[] = [];
let disconnected = 0;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = (height) =>
          callback(
            [
              {
                borderBoxSize: [{ blockSize: height, inlineSize: 300 }],
              } as unknown as ResizeObserverEntry,
            ],
            this as unknown as ResizeObserver,
          );
      }
      observe(element: Element, options?: ResizeObserverOptions) {
        observed.push({ element, options });
      }
      unobserve() {}
      disconnect() {
        disconnected += 1;
      }
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resize = null;
  observed = [];
  disconnected = 0;
});

function Bar() {
  const float = useRef<HTMLDivElement>(null);
  useReserveSpace(float);
  return <div ref={float} data-testid="float" />;
}

function mount() {
  const page = render(
    <div data-testid="host">
      <Bar />
    </div>,
  );
  const host = page.getByTestId("host");
  return { page, space: () => host.style.getPropertyValue("--sc-review-bar-space") };
}

test("the bar reserves its border-box height on its host", () => {
  const { page, space } = mount();
  expect(observed).toEqual([
    { element: page.getByTestId("float"), options: { box: "border-box" } },
  ]);
  act(() => resize!(115.4));
  expect(space()).toBe("116px");
});

test("the reserve tracks later border-box height changes", () => {
  const { space } = mount();
  act(() => resize!(116));
  act(() => resize!(150));
  expect(space()).toBe("150px");
});

test("unmounting the bar gives the room back", () => {
  const { page, space } = mount();
  act(() => resize!(116));
  page.unmount();
  expect(disconnected).toBe(1);
  expect(space()).toBe("");
});

test("a late focus reveals the editor's actions above the bar without moving an unfocused diff", () => {
  function Editor() {
    const ref = useRef<HTMLDivElement>(null);
    useRevealComposer(ref);
    return (
      <div data-testid="column" data-sc-review-scroll="">
        <div ref={ref} data-testid="editor">
          <textarea aria-label="Comment" />
        </div>
      </div>
    );
  }
  const page = render(<Editor />);
  const column = page.getByTestId("column");
  const editor = page.getByTestId("editor");
  column.style.setProperty("--sc-review-bar-space", "111px");
  vi.spyOn(column, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 312, 338, 540));
  vi.spyOn(editor, "getBoundingClientRect").mockReturnValue(new DOMRect(60, 666, 249, 136));
  expect(observed).toHaveLength(0);
  const comment = page.getByRole("textbox");
  comment.focus();
  expect(observed.map(({ element }) => element)).toEqual([editor, column]);
  act(() => resize!(136));
  expect(column.scrollTop).toBe(69);
  comment.blur();
  expect(disconnected).toBe(1);
  act(() => resize!(136));
  expect(column.scrollTop).toBe(69);
});
