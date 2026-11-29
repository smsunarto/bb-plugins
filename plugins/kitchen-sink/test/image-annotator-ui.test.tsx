import { afterEach, beforeAll, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { act, fireEvent, screen, waitFor } = await import("@testing-library/react");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { AnnotatorOverlay } = await import("../src/app/image-annotator/Annotator.tsx");
const { annotateRequest, closeAnnotator, openAnnotator } =
  await import("../src/app/image-annotator/request.ts");

/** A 1×1 PNG; the stubbed bitmap reports it as 100×50 so client and image pixels match. */
const SRC =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const IMAGE = { width: 100, height: 50 };

beforeAll(() => {
  const target = globalThis as Record<string, unknown>;
  // jsdom has no PointerEvent; a MouseEvent with a pointer id carries clientX/Y the same way.
  if (!("PointerEvent" in window)) {
    class PointerEvent extends (window as Window & typeof globalThis).MouseEvent {
      readonly pointerId: number;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
      }
    }
    (window as unknown as Record<string, unknown>)["PointerEvent"] = PointerEvent;
    target["PointerEvent"] = PointerEvent;
  }
  target["createImageBitmap"] = async () => ({ ...IMAGE, close() {} });
  URL.createObjectURL = () => "blob:annotator";
  URL.revokeObjectURL = () => {};
  target["ResizeObserver"] = class {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe() {
      this.callback(
        [{ contentRect: { width: IMAGE.width, height: IMAGE.height } } as ResizeObserverEntry],
        this as never,
      );
    }
    disconnect() {}
  };
  const prototype = window.Element.prototype as unknown as Record<string, unknown>;
  prototype["setPointerCapture"] = () => {};
  prototype["releasePointerCapture"] = () => {};
  prototype["hasPointerCapture"] = () => false;
  const rect = prototype["getBoundingClientRect"] as () => DOMRect;
  prototype["getBoundingClientRect"] = function (this: Element) {
    return this.tagName.toLowerCase() === "svg"
      ? ({ left: 0, top: 0, ...IMAGE } as DOMRect)
      : rect.call(this);
  };
  // jsdom has no canvas: a recording 2D context and an encoder that yields a PNG blob.
  const canvas = window.HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
  canvas["getContext"] = () =>
    new Proxy({}, { get: (_, key) => (key === "fillStyle" ? "red" : () => {}), set: () => true });
  canvas["toBlob"] = (done: (blob: Blob) => void) =>
    done(new Blob([new Uint8Array([137, 80])], { type: "image/png" }));
});

afterEach(() => act(() => closeAnnotator()));

function render(sdk: Record<string, unknown> = {}) {
  return renderSlot(
    { id: "image-annotator", component: AnnotatorOverlay } as never,
    {},
    {
      pluginId: "kitchen-sink",
      context: { projectId: "proj_1", threadId: "thr_1" },
      composer: { scope: { kind: "thread", threadId: "thr_1" }, text: "Context first" },
      rpc: {
        imageAnnotationPrompt: ({ comments }: { comments: { comment: string }[] }) => ({
          text: `Pins: ${comments.map((c) => c.comment).join("; ")}`,
        }),
      } as never,
      sdk: sdk as never,
    },
  );
}

async function openImage() {
  act(() => openAnnotator({ src: SRC, alt: "shot.png", paneId: null }));
  return await waitFor(() => {
    const svg = document.querySelector('svg[aria-label="Annotations"]');
    if (!svg) throw new Error("annotator not ready");
    return svg;
  });
}

function press(svg: Element, from: { x: number; y: number }, to = from) {
  const at = (point: { x: number; y: number }) => ({
    clientX: point.x,
    clientY: point.y,
    button: 0,
    pointerId: 1,
  });
  fireEvent.pointerDown(svg, at(from));
  fireEvent.pointerMove(svg, at(to));
  fireEvent.pointerUp(svg, at(to));
}

const escape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

test("Escape steps back, asks once, then discards every annotation", async () => {
  render();
  const svg = await openImage();
  fireEvent.click(screen.getByRole("button", { name: "Numbered comment" }));
  press(svg, { x: 20, y: 20 });
  const comment = await screen.findByRole("textbox", { name: "Comment 1" });
  await waitFor(() => expect(document.activeElement).toBe(comment));

  escape(); // leaves the field
  expect(document.activeElement).not.toBe(comment);
  escape(); // clears the selection
  expect(annotateRequest()).not.toBeNull();
  escape(); // asks before discarding
  expect(screen.getByRole("alert").textContent).toContain("discard");
  escape(); // discards
  await waitFor(() => expect(annotateRequest()).toBeNull());

  await openImage();
  expect(screen.queryByRole("textbox", { name: "Comment 1" })).toBeNull();
});

test("Cancel discards without writing anything", async () => {
  const slot = render({
    projects: { attachments: { upload: () => Promise.reject(new Error("must not upload")) } },
  });
  const svg = await openImage();
  press(svg, { x: 10, y: 10 }, { x: 60, y: 40 });
  expect(svg.querySelectorAll("[data-shape-id]")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());
  expect(slot.inspection.sdkCalls).toEqual([]);
  expect(slot.inspection.composer.draft.text).toBe("Context first");
});

test("rectangles, text and pins can be moved, deleted and undone", async () => {
  render();
  const svg = await openImage();
  press(svg, { x: 10, y: 10 }, { x: 60, y: 40 });
  fireEvent.click(screen.getByRole("button", { name: "Text" }));
  press(svg, { x: 70, y: 5 });
  const text = await screen.findByDisplayValue("Text");
  fireEvent.change(text, { target: { value: "Too dark" } });
  expect(svg.textContent).toContain("Too dark");
  fireEvent.blur(text);
  expect(svg.querySelectorAll("[data-shape-id]")).toHaveLength(2);

  fireEvent.click(screen.getByRole("button", { name: "Select and move" }));
  const box = svg.querySelector("[data-shape-id] rect")!;
  press(box, { x: 10, y: 10 }, { x: 30, y: 20 });
  expect(svg.querySelector("[data-shape-id] rect")?.getAttribute("x")).toBe("30");

  fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
  expect(svg.querySelectorAll("[data-shape-id]")).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(svg.querySelectorAll("[data-shape-id]")).toHaveLength(2);
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(svg.querySelector("[data-shape-id] rect")?.getAttribute("x")).toBe("10");
  fireEvent.click(screen.getByRole("button", { name: "Redo" }));
  expect(svg.querySelector("[data-shape-id] rect")?.getAttribute("x")).toBe("30");
});

test("Add to composer puts the PNG and the numbered comments in the thread's draft, without sending", async () => {
  const uploads: { projectId: string; filename: string; type: string }[] = [];
  const slot = render({
    threads: { get: async () => ({ id: "thr_1", projectId: "proj_1" }) },
    projects: {
      attachments: {
        upload: async ({
          projectId,
          clientFile,
          filename,
        }: {
          projectId: string;
          clientFile: Blob;
          filename: string;
        }) => {
          uploads.push({ projectId, filename, type: clientFile.type });
          return {
            type: "localImage",
            path: `attachments/${filename}`,
            name: filename,
            sizeBytes: 2,
          };
        },
      },
    },
  });
  const svg = await openImage();
  fireEvent.click(screen.getByRole("button", { name: "Numbered comment" }));
  press(svg, { x: 20, y: 20 });
  const comment = await screen.findByRole("textbox", { name: "Comment 1" });
  fireEvent.change(comment, { target: { value: "Button is cut off" } });
  fireEvent.blur(comment);
  fireEvent.change(screen.getByPlaceholderText("What should the agent do?"), {
    target: { value: "Fix it" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add to composer" }));

  await waitFor(() => expect(annotateRequest()).toBeNull());
  expect(uploads).toEqual([
    { projectId: "proj_1", filename: "shot-annotated.png", type: "image/png" },
  ]);
  const { draft, submits } = slot.inspection.composer;
  expect(draft.text).toBe("Context first\n\nPins: Button is cut off\n\nFix it");
  expect(draft.attachments.map(({ path }) => path)).toEqual(["attachments/shot-annotated.png"]);
  expect(submits).toEqual([]);
  expect(slot.inspection.rpcCalls.map(({ method }) => method)).toEqual(["imageAnnotationPrompt"]);
});
