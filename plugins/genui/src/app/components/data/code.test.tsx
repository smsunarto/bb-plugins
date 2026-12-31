// @vitest-environment jsdom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import type * as PluginSdkApp from "@get-bb/plugin-sdk/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { SnippetShown } from "../../../core/components/data/snippet";
import { GalleryDrawingHeight, UiRuntimeContext, type UiRuntime } from "../../block/runtime";
import { Snippet } from "./code";
import { useDrawnHeight } from "./drawing";

vi.mock("@get-bb/plugin-sdk/app", async (importOriginal) => ({
  ...(await importOriginal<typeof PluginSdkApp>()),
  experimental_Icon: ({ name }: { name: string }) => <i data-icon={name} />,
  experimental_SourceCode: ({ content }: { content: string }) => <pre>{content}</pre>,
}));

const runtime: UiRuntime = {
  setValue() {},
  run: async () => {},
  openFile: null,
  loadImage: null,
  holdHeight: () => () => {},
  readText: null,
  loadVideo: null,
  superseded: false,
  threadId: null,
  blockKey: null,
};

// jsdom has no ResizeObserver; the code frame's held height only needs one to exist.
class BoxObserver {
  observe() {}
  disconnect() {}
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", BoxObserver);
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Snippet", () => {
  /** A Snippet of src/app.ts lines 3–5 as the evaluator hands it over, with `shown` in one of its states. */
  function snippet(shown: SnippetShown) {
    act(() =>
      root.render(
        <UiRuntimeContext value={runtime}>
          <Snippet props={{ path: "src/app.ts", from: 3, to: 5, shown, language: "typescript" }} />
        </UiRuntimeContext>,
      ),
    );
    return {
      caption: container.querySelector(".font-mono")?.textContent,
      code: container.querySelector("pre")?.textContent ?? null,
      status:
        container.querySelector('output, [role="status"]')?.getAttribute("aria-label") ?? null,
      copy: container.querySelector('button[aria-label="Copy code"]') !== null,
    };
  }

  it("shows the lines it got, captioned with the range on screen, and offers to copy them", () => {
    expect(snippet({ status: "ready", code: "const a = 1;\nconst b = 2;" })).toEqual({
      caption: "src/app.tsL3–4",
      code: "const a = 1;\nconst b = 2;",
      status: null,
      copy: true,
    });
  });

  it("holds a loading placeholder for the range asked for while the file is read", () => {
    expect(snippet({ status: "loading" })).toEqual({
      caption: "src/app.tsL3–5",
      code: null,
      status: "Loading src/app.ts L3–5",
      copy: false,
    });
  });

  it("says why it cannot show the file, with nothing to copy", () => {
    expect(snippet({ status: "error", error: "file not found" })).toMatchObject({
      caption: "src/app.tsL3–5",
      code: null,
      copy: false,
    });
    expect(container.textContent).toContain("Couldn't show src/app.ts L3–5: file not found");
  });
});

describe("a diagram's held height", () => {
  /** A box held by useDrawnHeight while BB's placeholder shows. */
  function Drawing({ source }: { source: string }) {
    const box = useRef<HTMLDivElement>(null);
    useDrawnHeight(box, false, source);
    return (
      <div ref={box} data-testid="drawing">
        <p>Rendering diagram...</p>
      </div>
    );
  }

  let frames: Map<number, FrameRequestCallback>;
  let reads: ReturnType<typeof vi.fn<() => number>>;
  beforeEach(() => {
    frames = new Map();
    let next = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.set(++next, callback);
      return next;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    reads = vi.fn<() => number>(() => 200);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(reads);
  });

  /** BB's drawing replacing the placeholder, and its mutation records delivered. */
  async function draw(): Promise<HTMLElement> {
    const box = container.querySelector<HTMLElement>('[data-testid="drawing"]')!;
    await act(async () => {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("aria-roledescription", "flowchart-v2");
      box.replaceChildren(svg);
    });
    return box;
  }

  function stored(): [string, number][] {
    return JSON.parse(localStorage.getItem("bb.genui.drawnHeights") ?? "[]") as [string, number][];
  }

  it("reserves the gallery drawing on first visit and prefers the user's own measurement later", async () => {
    const example = (
      <GalleryDrawingHeight.Provider value={478}>
        <Drawing source="graph TD; A-->C" />
      </GalleryDrawingHeight.Provider>
    );
    act(() => root.render(example));
    const box = container.querySelector<HTMLElement>('[data-testid="drawing"]')!;
    expect(box.style.height).toBe("478px");
    await draw();
    expect(box.style.height).toBe("");
    expect(box.style.getPropertyValue("--genui-drawing-height")).toBe("");
    act(() => [...frames.values()].forEach((callback) => callback(0)));
    act(() => root.render(null));
    act(() => root.render(example));
    expect(container.querySelector<HTMLElement>('[data-testid="drawing"]')!.style.height).toBe(
      "200px",
    );
  });

  it("bounds a source fallback by the reserved drawing and releases that limit on a successful retry", async () => {
    act(() =>
      root.render(
        <GalleryDrawingHeight.Provider value={117}>
          <Drawing source="graph TD; B-->C" />
        </GalleryDrawingHeight.Provider>,
      ),
    );
    const box = container.querySelector<HTMLElement>('[data-testid="drawing"]')!;
    await act(async () => {
      box.replaceChildren(document.createElement("pre"));
    });
    expect(box.style.overflow).toBe("");
    expect(box.style.getPropertyValue("--genui-drawing-height")).toBe("117px");
    await draw();
    expect(box.style.getPropertyValue("--genui-drawing-height")).toBe("");
  });

  it("releases the box when it draws and measures it a frame later, never inside the mutation callback", async () => {
    act(() => root.render(<Drawing source="graph TD; A-->B" />));
    reads.mockClear();
    const box = await draw();
    expect(box.style.minHeight).toBe("");
    expect(reads).not.toHaveBeenCalled();
    expect(frames.size).toBe(1);
    // A later mutation in the same frame asks for no second measurement.
    await act(async () => box.append(document.createElement("span")));
    expect(frames.size).toBe(1);
    act(() => [...frames.values()].forEach((callback) => callback(0)));
    expect(reads).toHaveBeenCalledTimes(1);
    expect(stored()).toContainEqual([expect.stringMatching(/^l:0:/), 200]);
  });

  it("cancels the pending measurement when it unmounts", async () => {
    act(() => root.render(<Drawing source="graph TD; C-->D" />));
    await draw();
    expect(frames.size).toBe(1);
    reads.mockClear();
    act(() => root.render(<></>));
    expect(frames.size).toBe(0);
    expect(reads).not.toHaveBeenCalled();
  });
});
