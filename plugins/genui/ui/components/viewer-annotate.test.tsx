// @vitest-environment jsdom
// Annotate in the picture viewer hands the picture to kitchen-sink's annotator
// through window events, and shows only while an annotator answers.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UiRuntimeContext, type UiRuntime } from "../runtime";
import { ANNOTATE_EVENT, ANNOTATE_PROBE_EVENT, ImageViewer } from "./viewer";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  experimental_usePluginId: () => "genui",
  useSettings: () => ({ values: { animations: false }, isLoading: false }),
  experimental_Icon: () => <span aria-hidden="true" />,
}));

let root: Root;
// The viewer reads only `openFile` from the runtime.
const RUNTIME = { openFile: null } as unknown as UiRuntime;
const picture = { url: "/api/files/chart.png", alt: "Revenue chart", caption: null };

function open(onClose = () => undefined) {
  root = createRoot(document.body.appendChild(document.createElement("div")));
  act(() =>
    root.render(
      <UiRuntimeContext.Provider value={RUNTIME}>
        <ImageViewer items={[picture]} index={0} onIndex={() => undefined} onClose={onClose} />
      </UiRuntimeContext.Provider>,
    ),
  );
}

const annotate = () =>
  [...document.querySelectorAll("button")].find((button) =>
    button.textContent?.includes("Annotate"),
  );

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

describe("Annotate in the picture viewer", () => {
  it("is absent when no annotator answers the probe", () => {
    open();
    expect(annotate()).toBeUndefined();
  });

  it("closes the viewer and sends the picture to the annotator", async () => {
    const answer = (event: Event) => event.preventDefault();
    const requests: unknown[] = [];
    const take = (event: Event) => requests.push((event as CustomEvent).detail);
    window.addEventListener(ANNOTATE_PROBE_EVENT, answer);
    window.addEventListener(ANNOTATE_EVENT, take);
    const onClose = vi.fn();
    try {
      open(onClose);
      const button = annotate();
      expect(button?.textContent).toContain("Annotate");
      act(() => button!.click());
      expect(onClose).toHaveBeenCalledOnce();
      // The request waits a frame, until the viewer and its focus trap are gone.
      expect(requests).toEqual([]);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      expect(requests).toEqual([{ src: picture.url, alt: picture.alt }]);
    } finally {
      window.removeEventListener(ANNOTATE_PROBE_EVENT, answer);
      window.removeEventListener(ANNOTATE_EVENT, take);
    }
  });
});
