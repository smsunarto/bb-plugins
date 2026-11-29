import { afterEach, beforeAll, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { act, fireEvent, screen, waitFor } = await import("@testing-library/react");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { AnnotatorOverlay } = await import("../src/app/image-annotator/Annotator.tsx");
const { annotateRequest, annotateTarget, closeAnnotator, openAnnotator } =
  await import("../src/app/image-annotator/request.ts");
const { COLOR_HEX } = await import("../src/app/image-annotator/model.ts");

/** A 1×1 PNG; the stubbed bitmap reports it as 100×50 so client and image pixels match. */
const SRC =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const IMAGE = { width: 100, height: 50 };

/** Where the stage's frame and SVG sit, and the pointer kind; tests that move them reset them after. */
let frameSize = { ...IMAGE };
let svgBox = { left: 0, top: 0, ...IMAGE };
let coarse = false;
/** Text the PNG burn drew, with its baseline. */
let burned: { text: string; y: number }[] = [];

beforeAll(() => {
  const target = globalThis as Record<string, unknown>;
  // jsdom has no PointerEvent; a MouseEvent with a pointer id carries clientX/Y the same way.
  if (!("PointerEvent" in window)) {
    class PointerEvent extends (window as Window & typeof globalThis).MouseEvent {
      readonly pointerId: number;
      readonly pointerType: string;
      constructor(type: string, init: PointerEventInit = {}) {
        super(type, init);
        this.pointerId = init.pointerId ?? 1;
        this.pointerType = init.pointerType ?? "";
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
      this.callback([{ contentRect: { ...frameSize } } as ResizeObserverEntry], this as never);
    }
    disconnect() {}
  };
  target["matchMedia"] = (query: string) => ({
    matches: query === "(pointer: coarse)" && coarse,
    addEventListener() {},
    removeEventListener() {},
  });
  const prototype = window.Element.prototype as unknown as Record<string, unknown>;
  prototype["setPointerCapture"] = () => {};
  prototype["releasePointerCapture"] = () => {};
  prototype["hasPointerCapture"] = () => false;
  prototype["scrollIntoView"] = () => {};
  const rect = prototype["getBoundingClientRect"] as () => DOMRect;
  prototype["getBoundingClientRect"] = function (this: Element) {
    return this.tagName.toLowerCase() === "svg" ? ({ ...svgBox } as DOMRect) : rect.call(this);
  };
  // jsdom has no canvas: a context that draws nothing and an encoder that yields a PNG blob.
  const canvas = window.HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
  canvas["getContext"] = () =>
    new Proxy(
      {},
      {
        get: (_, key) =>
          key === "fillText"
            ? (text: string, _x: number, y: number) => burned.push({ text, y })
            : () => {},
        set: () => true,
      },
    );
  canvas["toBlob"] = (done: (blob: Blob) => void) =>
    done(new Blob([new Uint8Array([137, 80])], { type: "image/png" }));
});

afterEach(() => {
  act(() => closeAnnotator());
  frameSize = { ...IMAGE };
  svgBox = { left: 0, top: 0, ...IMAGE };
  coarse = false;
  burned = [];
});

type Upload = { projectId: string; filename: string; type: string };

function render({
  upload,
  scope = { kind: "thread", threadId: "thr_1" },
  context = { projectId: "proj_1", threadId: "thr_1" },
}: {
  upload?: (args: { projectId: string; clientFile: Blob; filename: string }) => Promise<unknown>;
  scope?: { kind: "thread"; threadId: string } | { kind: "new-thread"; projectId: string };
  context?: { projectId: string; threadId?: string };
} = {}) {
  const uploads: Upload[] = [];
  const slot = renderSlot(
    { id: "image-annotator", component: AnnotatorOverlay } as never,
    {},
    {
      pluginId: "kitchen-sink",
      context,
      composer: { scope, text: "Context first" },
      sdk: {
        threads: { get: async () => ({ id: "thr_1", projectId: "proj_1" }) },
        projects: {
          attachments: {
            upload:
              upload ??
              (async ({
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
              }),
          },
        },
      } as never,
    },
  );
  return { slot, uploads };
}

async function openImage() {
  act(() => openAnnotator({ src: SRC, alt: "shot.png" }));
  return await waitFor(() => {
    const svg = document.querySelector('svg[aria-label="Annotations"]');
    if (!svg) throw new Error("annotator not ready");
    return svg;
  });
}

/** A mouse press at `point`; a mouse press moves no focus here, as jsdom runs no default actions. */
const at = (point: { x: number; y: number }, pointerId = 1) => ({
  clientX: point.x,
  clientY: point.y,
  button: 0,
  pointerId,
  pointerType: "mouse",
});

/** A press, a move and a release: one gesture, flushed past the frame it redraws in. */
async function press(target: Element, from: { x: number; y: number }, to = from) {
  fireEvent.pointerDown(target, at(from));
  fireEvent.pointerMove(target, at(to));
  fireEvent.pointerUp(target, at(to));
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
}

const escape = () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
const tool = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const shapes = (svg: Element) => svg.querySelectorAll("[data-shape-id]");

test("the overlay offers Annotate only where there is a thread to send to", () => {
  const thread = render();
  expect(annotateTarget()).toBe("thr_1");
  thread.slot.unmount();
  expect(annotateTarget()).toBeNull();
  render({ scope: { kind: "new-thread", projectId: "proj_1" }, context: { projectId: "proj_1" } });
  expect(annotateTarget()).toBeNull();
});

test("Escape steps back, asks once, then discards every annotation", async () => {
  render();
  const svg = await openImage();
  tool("Numbered comment");
  await press(svg, { x: 20, y: 20 });
  const comment = await screen.findByRole("textbox", { name: "Comment 1" });
  await waitFor(() => expect(document.activeElement).toBe(comment));

  escape(); // leaves the field for the editor
  expect(document.activeElement).toBe(screen.getByRole("dialog"));
  // Marked modal, so page-wide key handlers (vimium's Escape sequences) leave its keys alone.
  expect(screen.getByRole("dialog").getAttribute("aria-modal")).toBe("true");
  escape(); // clears the selection
  expect(annotateRequest()).not.toBeNull();
  escape(); // asks before discarding
  expect(screen.getByRole("alert").textContent).toContain("discard");

  // Drawing again withdraws the warning: the next Escape asks afresh.
  tool("Rectangle");
  await press(svg, { x: 40, y: 10 }, { x: 80, y: 40 });
  expect(screen.queryByRole("alert")).toBeNull();
  escape(); // clears the new rectangle's selection
  escape(); // asks again
  expect(screen.getByRole("alert").textContent).toContain("discard");
  escape(); // discards
  await waitFor(() => expect(annotateRequest()).toBeNull());

  await openImage();
  expect(screen.queryByRole("textbox", { name: "Comment 1" })).toBeNull();
});

test("Cancel discards without writing anything", async () => {
  const { slot } = render({ upload: () => Promise.reject(new Error("must not upload")) });
  const svg = await openImage();
  await press(svg, { x: 10, y: 10 }, { x: 60, y: 40 });
  expect(shapes(svg)).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());
  expect(slot.inspection.sdkCalls).toEqual([]);
  expect(slot.inspection.composer.draft.text).toBe("Context first");
});

test("rectangles and text can be moved, recoloured, deleted and undone", async () => {
  render();
  const svg = await openImage();
  await press(svg, { x: 10, y: 10 }, { x: 60, y: 40 });
  tool("Text");
  await press(svg, { x: 70, y: 5 });
  fireEvent.change(await screen.findByDisplayValue("Text"), { target: { value: "Too dark" } });
  expect(svg.textContent).toContain("Too dark");
  expect(shapes(svg)).toHaveLength(2);

  tool("Select and move");
  const box = () => svg.querySelector("[data-shape-id] rect:nth-of-type(2)")!;
  await press(box(), { x: 10, y: 10 }, { x: 30, y: 15 });
  expect(box().getAttribute("x")).toBe("30");
  // Dragged far off the image, it stops at the edge.
  await press(box(), { x: 30, y: 15 }, { x: 500, y: 15 });
  expect(box().getAttribute("x")).toBe(String(IMAGE.width - 50));

  // With the next mark set to blue, the swatches still show the selected red mark's colour.
  const blue = screen.getByRole("radio", { name: "Blue" });
  await press(svg, { x: 10, y: 45 }); // empty: deselects
  fireEvent.click(blue);
  await press(box(), { x: 50, y: 15 }); // selects the rectangle
  expect(screen.getByRole("radio", { name: "Red" })).toHaveProperty("checked", true);
  expect(blue).toHaveProperty("checked", false);
  fireEvent.click(blue); // recolours it
  expect(box().getAttribute("stroke")).toBe(COLOR_HEX.blue);

  fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
  expect(shapes(svg)).toHaveLength(1);
  tool("Undo");
  expect(shapes(svg)).toHaveLength(2);
  tool("Undo"); // the recolour
  expect(box().getAttribute("stroke")).toBe(COLOR_HEX.red);
  tool("Undo"); // the second move
  expect(box().getAttribute("x")).toBe("30");
  tool("Redo");
  expect(box().getAttribute("x")).toBe(String(IMAGE.width - 50));
  expect(svg.textContent).toContain("Too dark");
});

test("a second finger neither moves nor ends the first finger's drawing", async () => {
  render();
  const svg = await openImage();
  fireEvent.pointerDown(svg, at({ x: 10, y: 10 }, 1));
  fireEvent.pointerDown(svg, at({ x: 90, y: 45 }, 2));
  fireEvent.pointerMove(svg, at({ x: 90, y: 45 }, 2));
  fireEvent.pointerUp(svg, at({ x: 90, y: 45 }, 2));
  fireEvent.pointerCancel(svg, at({ x: 90, y: 45 }, 2));
  expect(shapes(svg)).toHaveLength(0);
  fireEvent.pointerMove(svg, at({ x: 40, y: 30 }, 1));
  fireEvent.pointerUp(svg, at({ x: 40, y: 30 }, 1));
  expect(shapes(svg)).toHaveLength(1);
  const drawn = svg.querySelector("[data-shape-id] rect:nth-of-type(2)")!;
  expect([drawn.getAttribute("width"), drawn.getAttribute("height")]).toEqual(["30", "20"]);
});

test("a finger's press leaves the field for the editor, so its shortcuts still work", async () => {
  render();
  const svg = await openImage();
  tool("Numbered comment");
  await press(svg, { x: 20, y: 20 });
  const comment = await screen.findByRole("textbox", { name: "Comment 1" });
  await waitFor(() => expect(document.activeElement).toBe(comment));

  tool("Rectangle");
  const touch = (point: { x: number; y: number }) => ({ ...at(point), pointerType: "touch" });
  fireEvent.pointerDown(svg, touch({ x: 40, y: 10 }));
  expect(document.activeElement).toBe(screen.getByRole("dialog"));
  fireEvent.pointerMove(svg, touch({ x: 80, y: 40 }));
  fireEvent.pointerUp(svg, touch({ x: 80, y: 40 }));
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  expect(shapes(svg)).toHaveLength(2);
  expect(document.activeElement).toBe(screen.getByRole("dialog"));

  fireEvent.keyDown(document.activeElement!, { key: "z", ctrlKey: true });
  expect(shapes(svg)).toHaveLength(1);
});

test("a press outside the editor keeps it open", async () => {
  render();
  const svg = await openImage();
  await press(svg, { x: 10, y: 10 }, { x: 60, y: 40 });
  // Radix dismisses on the click that follows a press outside.
  fireEvent.pointerDown(document.body, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(document.body, { button: 0, pointerType: "mouse" });
  fireEvent.click(document.body);
  await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  expect(annotateRequest()).not.toBeNull();
  expect(shapes(svg)).toHaveLength(1);
});

test("typing is kept when the next press goes to the image or a button, with no blur first", async () => {
  const { slot } = render();
  const svg = await openImage();
  tool("Numbered comment");
  await press(svg, { x: 20, y: 20 });
  tool("Rectangle");
  const comment = () => screen.getByRole("textbox", { name: "Comment 1" });
  fireEvent.change(await screen.findByRole("textbox", { name: "Comment 1" }), {
    target: { value: "Button is cut off" },
  });
  // A press on the image while the field stays mounted and focused: the typing becomes its own
  // undo step, before the rectangle, so undoing the rectangle keeps it.
  await press(svg, { x: 40, y: 5 }, { x: 90, y: 30 });
  expect(shapes(svg)).toHaveLength(2);
  fireEvent.keyDown(svg, { key: "z", ctrlKey: true });
  expect(shapes(svg)).toHaveLength(1);
  expect(comment()).toHaveProperty("value", "Button is cut off");

  fireEvent.change(comment(), { target: { value: "Button is cut off on phones" } });
  fireEvent.change(screen.getByPlaceholderText("What should the agent do?"), {
    target: { value: "Fix it" },
  });
  // WebKit keeps focus in the field when a button is pressed: no blur before the send.
  fireEvent.click(screen.getByRole("button", { name: "Add to composer" }));

  await waitFor(() => expect(annotateRequest()).toBeNull());
  const { draft, submits } = slot.inspection.composer;
  expect(draft.text).toStartWith(
    "Context first\n\nI annotated the attached image `shot-annotated.png`",
  );
  expect(draft.text).toContain("1. at (20, 20) — Button is cut off on phones");
  expect(draft.text).toEndWith("\n\nFix it");
  expect(draft.attachments.map(({ path }) => path)).toEqual(["attachments/shot-annotated.png"]);
  expect(submits).toEqual([]);
});

test("Cancel during an add leaves the draft alone, and a late finish can't close the next image", async () => {
  let finish!: (value: unknown) => void;
  const { slot } = render({ upload: () => new Promise((resolve) => (finish = resolve)) });
  const svg = await openImage();
  await press(svg, { x: 10, y: 10 }, { x: 60, y: 40 });
  fireEvent.click(screen.getByRole("button", { name: "Add to composer" }));
  await waitFor(() => expect(finish).toBeDefined());
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());

  await openImage();
  const next = annotateRequest();
  await act(async () => {
    finish({ type: "localImage", path: "attachments/late.png", name: "late.png", sizeBytes: 2 });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(slot.inspection.composer.draft.text).toBe("Context first");
  expect(slot.inspection.composer.draft.attachments).toEqual([]);
  expect(annotateRequest()).toBe(next);
});

test("a drag keeps following the pointer when the layout moves the image mid-gesture", async () => {
  render();
  const svg = await openImage();
  fireEvent.pointerDown(svg, at({ x: 10, y: 10 }));
  // As when a press leaves a field and the page reflows: the image is now 20px lower and half as big.
  svgBox = { left: 0, top: 20, width: IMAGE.width / 2, height: IMAGE.height / 2 };
  fireEvent.pointerMove(svg, at({ x: 30, y: 40 }));
  fireEvent.pointerUp(svg, at({ x: 30, y: 40 }));
  // The far corner is under the pointer: client (30, 40) is image (60, 40) in the new layout.
  const drawn = svg.querySelector("[data-shape-id] rect:nth-of-type(2)")!;
  expect(["x", "y", "width", "height"].map((name) => drawn.getAttribute(name))).toEqual([
    "10",
    "10",
    "50",
    "30",
  ]);
});

test("Escape in a field hands keys back to the editor: undo works and what is sent is what is shown", async () => {
  const { slot } = render();
  const svg = await openImage();
  tool("Numbered comment");
  await press(svg, { x: 20, y: 20 });
  const comment = await screen.findByRole("textbox", { name: "Comment 1" });
  fireEvent.change(comment, { target: { value: "yellow-pin extra words" } });
  fireEvent.keyDown(comment, { key: "Escape" });
  expect(document.activeElement).toBe(screen.getByRole("dialog"));
  fireEvent.keyDown(document.activeElement!, { key: "z", ctrlKey: true });
  expect(screen.getByRole("textbox", { name: "Comment 1" })).toHaveProperty("value", "");
  fireEvent.click(screen.getByRole("button", { name: "Add to composer" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());
  expect(slot.inspection.composer.draft.text).not.toContain("yellow-pin");
});

test("on a touch screen, marks are grabbable by a finger however small the image is shown", async () => {
  coarse = true;
  frameSize = { width: IMAGE.width / 2, height: IMAGE.height / 2 };
  svgBox = { left: 0, top: 0, ...frameSize };
  render();
  const svg = await openImage();
  fireEvent.pointerDown(svg, at({ x: 5, y: 5 }));
  fireEvent.pointerMove(svg, at({ x: 30, y: 20 }));
  fireEvent.pointerUp(svg, at({ x: 30, y: 20 }));
  tool("Numbered comment");
  await press(svg, { x: 40, y: 10 });
  // Shown at half size, 44 CSS pixels are 88 image pixels.
  const handle = svg.querySelector("[data-shape-id] rect:nth-of-type(3)")!;
  expect(Number(handle.getAttribute("stroke-width"))).toBe(88);
  const pinHit = svg.querySelector("[data-shape-id] circle")!;
  expect(Number(pinHit.getAttribute("r"))).toBe(44);
});

test("text typed and sent without a blur is burned inside the image", async () => {
  render();
  const svg = await openImage();
  tool("Text");
  await press(svg, { x: 5, y: 30 });
  fireEvent.change(await screen.findByDisplayValue("Text"), {
    target: { value: "one\ntwo" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Add to composer" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());
  // Two 25px lines fill the 50px image only from its top; left at y 30, the second would fall off it.
  const lines = burned.filter(({ text }) => text === "one" || text === "two");
  expect(lines.map(({ text }) => text)).toEqual(["one", "two"]);
  for (const { y } of lines) expect(y).toBeLessThanOrEqual(IMAGE.height);
});
