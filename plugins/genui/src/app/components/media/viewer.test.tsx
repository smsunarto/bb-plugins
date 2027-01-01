// @vitest-environment jsdom
// The full-screen view (diagrams). While BB shows threads side by side it covers
// the pane of the block that opened it, not the whole window across both. It
// offers its picture to the annotator, and leaves a dialog over it alone.
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ANNOTATE_VIEWER_EVENT, type AnnotatableViewer } from "../../block/annotate";
import { FullScreen } from "./viewer";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_usePluginId: () => "genui",
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
  experimental_Icon: () => <span aria-hidden="true" />,
}));

const PANE = { top: 0, left: 320, width: 560, height: 900 };

let root: Root;
let host: HTMLElement;

/** BB's split view: `count` panes in a row, the block mounted in the first. */
function split(count: number): HTMLElement {
  const panes = Array.from({ length: count }, (_, index) => {
    const pane = document.createElement("div");
    pane.setAttribute("data-split-pane-id", `pane-${index + 1}`);
    document.body.append(pane);
    return pane;
  });
  panes[0]!.getBoundingClientRect = () =>
    DOMRect.fromRect({ x: PANE.left, y: PANE.top, width: PANE.width, height: PANE.height });
  const block = document.createElement("div");
  panes[0]!.append(block);
  return block;
}

const picture = async () => null;

function open(onClose = () => undefined, onKeyDown?: () => void, children: ReactNode = <div />) {
  root = createRoot(host);
  act(() =>
    root.render(
      <FullScreen label="Diagram" picture={picture} onClose={onClose} onKeyDown={onKeyDown}>
        {children}
      </FullScreen>,
    ),
  );
  return document.querySelector<HTMLElement>("[data-genui-viewer]")!;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

describe("FullScreen in BB's split view", () => {
  it("covers the pane of the block that opened it, and a tap on the rest of the window closes it", () => {
    host = split(2);
    const onClose = vi.fn();
    const view = open(onClose);
    expect([view.style.top, view.style.left, view.style.width, view.style.height]).toEqual([
      "0px",
      "320px",
      "560px",
      "900px",
    ]);
    const rest = view.previousElementSibling as HTMLElement;
    act(() => rest.click());
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("fills the window when BB shows one pane", () => {
    host = split(1);
    const view = open();
    expect(view.style.left).toBe("");
    expect(view.previousElementSibling).toBeNull();
  });
});

describe("FullScreen and what opens over it", () => {
  it("offers itself to the annotator while open, with its close button and its picture", async () => {
    host = split(1);
    const heard: AnnotatableViewer[] = [];
    const hear = (event: Event) => heard.push((event as CustomEvent<AnnotatableViewer>).detail);
    window.addEventListener(ANNOTATE_VIEWER_EVENT, hear);
    try {
      const view = open();
      expect(heard).toHaveLength(1);
      expect(heard[0]!.dialog).toBe(view);
      expect(heard[0]!.close.getAttribute("aria-label")).toBe("Close");
      expect(await heard[0]!.picture()).toBeNull();
      expect(heard[0]!.signal.aborted).toBe(false);
      act(() => root.render(null));
      expect(heard[0]!.signal.aborted).toBe(true);
    } finally {
      window.removeEventListener(ANNOTATE_VIEWER_EVENT, hear);
    }
  });

  it("closes on the first Escape: no control has focus, so no tooltip is open to take it", () => {
    host = split(1);
    const onClose = vi.fn();
    const view = open(onClose);
    expect(document.activeElement).toBe(view);
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
    act(
      () =>
        void view.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
        ),
    );
    expect(onClose).toHaveBeenCalledOnce();
    act(
      () =>
        void view.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Tab",
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          }),
        ),
    );
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close");
  });

  it("keeps focus from the page, but not from a dialog opened over it", () => {
    host = split(1);
    const behind = document.body.appendChild(document.createElement("button"));
    document.body.prepend(behind);
    const view = open();
    act(() => behind.focus());
    expect(view.contains(document.activeElement)).toBe(true);
    const over = document.createElement("div");
    over.setAttribute("role", "dialog");
    const field = over.appendChild(document.createElement("input"));
    document.body.append(over);
    act(() => field.focus());
    expect(document.activeElement).toBe(field);
  });

  it("leaves Escape pressed in a picture opened from inside it to that picture", async () => {
    const { createPortal } = await import("react-dom");
    host = split(1);
    const onClose = vi.fn();
    const onKeyDown = vi.fn();
    const view = open(
      onClose,
      onKeyDown,
      createPortal(
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- bb's lightbox is a div
        <div role="dialog">
          <button type="button">In the lightbox</button>
        </div>,
        document.body,
      ),
    );
    const escape = () =>
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    const inLightbox = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "In the lightbox",
    )!;
    // bb's lightbox listens on the window, so the key has to get there.
    const onWindow = vi.fn();
    window.addEventListener("keydown", onWindow);
    act(() => inLightbox.dispatchEvent(escape()));
    window.removeEventListener("keydown", onWindow);
    expect(onWindow).toHaveBeenCalledOnce();
    expect(onKeyDown).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    act(() => view.dispatchEvent(escape()));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
