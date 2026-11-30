import { afterEach, beforeAll, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { act, fireEvent, screen, waitFor, within } = await import("@testing-library/react");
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
  // Read live: the kit's media-query hook keeps one list per query.
  const matchMedia = (query: string) => ({
    get matches() {
      return query === "(pointer: coarse)" && coarse;
    },
    addEventListener() {},
    removeEventListener() {},
  });
  target["matchMedia"] = matchMedia;
  (window as unknown as Record<string, unknown>)["matchMedia"] = matchMedia;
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

afterEach(async () => {
  act(() => closeAnnotator());
  // The closed editor gives back its text box's history entry a moment later.
  await waitFor(() => expect(window.history.state?.ksAnnotatorTextBox).toBeUndefined());
  // Tests that seed history leave on their own entry; the next test starts on a fresh one.
  window.history.pushState(null, "", "/");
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
/** The annotator's own dialog. */
const editor = () => screen.getByRole("dialog", { name: /^Annotate / });
/** On a phone: the text box over the editor, if open. */
const textBox = () => screen.queryByRole("dialog", { name: /^Edit / });
/**
 * Holds frame callbacks until `runFrames`, and logs every focus() call, so a test sees when and
 * where focus moves. jsdom focuses inert elements, so "focus lands there eventually" can't tell a
 * late, correct move from an early one a browser would refuse.
 */
function controlFocus() {
  const frames: FrameRequestCallback[] = [];
  const focused: Element[] = [];
  const raf = window.requestAnimationFrame;
  const focus = window.HTMLElement.prototype.focus;
  const hold = (callback: FrameRequestCallback) => frames.push(callback);
  window.requestAnimationFrame = hold;
  globalThis.requestAnimationFrame = hold;
  window.HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) {
    focused.push(this);
    focus.call(this, options);
  };
  return {
    focused,
    runFrames: () => act(() => void frames.splice(0).forEach((callback) => callback(0))),
    restore() {
      window.requestAnimationFrame = raf;
      globalThis.requestAnimationFrame = raf;
      window.HTMLElement.prototype.focus = focus;
    },
  };
}
/** On a phone: Done in the open text box. */
const done = () => fireEvent.click(within(textBox()!).getByRole("button", { name: "Done" }));
/** The page's back button: one real history step, and the page's handling of it. */
const goBack = () =>
  act(
    () =>
      new Promise<void>((resolve) => {
        window.addEventListener("popstate", () => resolve(), { once: true });
        window.history.back();
      }),
  );
/** A thread page reached from another page, with router-style state on its entry. */
function seedThreadPage() {
  window.history.pushState({ key: "prev", idx: 0 }, "", "/prev");
  window.history.pushState({ key: "thread", idx: 1 }, "", "/thread");
}
const tool = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
/** The visible marks; each also has an invisible grab area drawn beneath all of them. */
const shapes = (svg: Element) => svg.querySelectorAll("g[data-shape-id]");
/** A rectangle mark's visible outline, the one stroked in a palette colour. */
const outline = (root: ParentNode) =>
  [...root.querySelectorAll("[data-shape-id] rect")].find((rect) =>
    Object.values(COLOR_HEX).includes(rect.getAttribute("stroke") as never),
  )!;
/** A rectangle mark's invisible grab band along its edge. */
const edgeBand = (root: ParentNode) => root.querySelector('[pointer-events="stroke"]')!;
/** The pins' invisible grab rings, in pin order. */
const pinRings = (root: ParentNode) => [...root.querySelectorAll('circle[fill="transparent"]')];
/**
 * The grab area a press at an image point lands on, else the SVG itself: jsdom does no hit
 * testing, so this finds the topmost ring or edge band that covers the point.
 */
function grabAt(svg: Element, point: { x: number; y: number }): Element {
  const grabs = [...svg.querySelectorAll(":not(g)[data-shape-id]")].reverse();
  const covers = (grab: Element) => {
    const n = (name: string) => Number(grab.getAttribute(name));
    if (grab.tagName === "circle")
      return Math.hypot(point.x - n("cx"), point.y - n("cy")) <= n("r");
    const reach = n("stroke-width") / 2;
    const within = (inset: number) =>
      point.x >= n("x") + inset &&
      point.x <= n("x") + n("width") - inset &&
      point.y >= n("y") + inset &&
      point.y <= n("y") + n("height") - inset;
    return within(-reach) && !within(reach);
  };
  return grabs.find(covers) ?? svg;
}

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
  expect(document.activeElement).toBe(editor());
  // Marked modal, so page-wide key handlers (vimium's Escape sequences) leave its keys alone.
  expect(editor().getAttribute("aria-modal")).toBe("true");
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
  const box = () => outline(svg);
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
  const drawn = outline(svg);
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
  expect(document.activeElement).toBe(editor());
  fireEvent.pointerMove(svg, touch({ x: 80, y: 40 }));
  fireEvent.pointerUp(svg, touch({ x: 80, y: 40 }));
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  expect(shapes(svg)).toHaveLength(2);
  expect(document.activeElement).toBe(editor());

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
  const drawn = outline(svg);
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
  expect(document.activeElement).toBe(editor());
  fireEvent.keyDown(document.activeElement!, { key: "z", ctrlKey: true });
  expect(screen.getByRole("textbox", { name: "Comment 1" })).toHaveProperty("value", "");
  fireEvent.click(screen.getByRole("button", { name: "Add to composer" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());
  expect(slot.inspection.composer.draft.text).not.toContain("yellow-pin");
});

test("on a touch screen, Select makes marks finger-sized; drawing tools still place marks", async () => {
  coarse = true;
  frameSize = { width: IMAGE.width / 2, height: IMAGE.height / 2 };
  svgBox = { left: 0, top: 0, ...frameSize };
  render();
  const svg = await openImage();
  // Image pixels are twice the client pixels here. Pin 1 at (30,26), then a rectangle around it,
  // (4,4)–(96,48), drawn after it. Each new pin opens the text box; Done closes it.
  tool("Numbered comment");
  await press(svg, { x: 15, y: 13 });
  done();
  expect(textBox()).toBeNull();
  tool("Rectangle");
  await press(svg, { x: 2, y: 2 }, { x: 48, y: 24 });
  expect(shapes(svg)).toHaveLength(2);

  // With the comment tool, a tap inside the rectangle places pin 2; the rectangle stays put.
  tool("Numbered comment");
  await press(grabAt(svg, { x: 66, y: 26 }), { x: 33, y: 13 });
  expect(shapes(svg)).toHaveLength(3);
  done();
  expect(textBox()).toBeNull();
  expect(outline(svg).getAttribute("x")).toBe("4");
  expect(Number(edgeBand(svg).getAttribute("stroke-width"))).toBeLessThan(44);

  // Under Select, 44 CSS pixels: 88 image pixels at half size.
  tool("Select and move");
  expect(Number(edgeBand(svg).getAttribute("stroke-width"))).toBe(88);
  expect(pinRings(svg).map((ring) => Number(ring.getAttribute("r")))).toEqual([44, 44]);
  // Pin 1's badge sits inside the rectangle's band and pin 2's ring; a press on it moves pin 1.
  // (jsdom does no hit testing; the browser check covers that the badge is on top.)
  const badge = [...svg.querySelectorAll("g[data-shape-id] circle")].find(
    (circle) => circle.getAttribute("cx") === "30" && circle.getAttribute("fill") !== "none",
  )!;
  await press(badge, { x: 15, y: 13 }, { x: 20, y: 13 });
  expect(outline(svg).getAttribute("x")).toBe("4");
  expect(pinRings(svg).map((ring) => ring.getAttribute("cx"))).toEqual(["40", "66"]);
});

test("with a mouse, Select keeps marks their drawn size", async () => {
  frameSize = { width: IMAGE.width / 2, height: IMAGE.height / 2 };
  svgBox = { left: 0, top: 0, ...frameSize };
  render();
  const svg = await openImage();
  fireEvent.pointerDown(svg, at({ x: 5, y: 5 }));
  fireEvent.pointerMove(svg, at({ x: 30, y: 20 }));
  fireEvent.pointerUp(svg, at({ x: 30, y: 20 }));
  tool("Select and move");
  expect(Number(edgeBand(svg).getAttribute("stroke-width"))).toBeLessThan(44);
});

test("a focused swatch isn't typing: Delete still removes the selected mark", async () => {
  render();
  const svg = await openImage();
  await press(svg, { x: 10, y: 10 }, { x: 60, y: 40 });
  const blue = screen.getByRole("radio", { name: "Blue" });
  blue.focus();
  fireEvent.keyDown(blue, { key: "Delete" });
  expect(shapes(svg)).toHaveLength(0);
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

test("marks draw rectangles, then text, then pins, over every grab area", async () => {
  render();
  const svg = await openImage();
  tool("Numbered comment");
  await press(svg, { x: 90, y: 10 });
  tool("Text");
  await press(svg, { x: 5, y: 5 });
  tool("Rectangle");
  await press(svg, { x: 30, y: 25 }, { x: 70, y: 45 });
  const children = [...svg.children];
  const marks = children.filter((child) => child.matches("g[data-shape-id]"));
  const grabs = children.filter((child) => child.matches(":not(g)[data-shape-id]"));
  expect(grabs.length).toBe(2);
  const firstMark = children.indexOf(marks[0]!);
  for (const grab of grabs) expect(children.indexOf(grab)).toBeLessThan(firstMark);
  const kinds = marks.map((mark) =>
    mark.querySelector("circle") ? "pin" : mark.querySelector("text") ? "text" : "rect",
  );
  expect(kinds).toEqual(["rect", "text", "pin"]);
});

test("on a phone, a new pin opens the text box; Done saves the comment as one step", async () => {
  coarse = true;
  render();
  const svg = await openImage();
  tool("Numbered comment");
  await press(svg, { x: 20, y: 20 });
  const box = await screen.findByRole("dialog", { name: "Edit Comment 1" });
  const field = box.querySelector("textarea")!;
  await waitFor(() => expect(document.activeElement).toBe(field));
  // The editor behind the box takes no taps or focus while it is open.
  for (const name of ["Add to composer", "Rectangle"])
    expect(screen.getByRole("button", { name }).closest("[inert]")).not.toBeNull();
  expect(svg.closest("[inert]")).not.toBeNull();
  fireEvent.change(field, { target: { value: "Button is cut off" } });
  // A new mark's box has no field to go back to, so the editor takes focus, a frame later: in
  // the frame Done closes the box, the editor behind it is still inert.
  const focus = controlFocus();
  try {
    fireEvent.click(within(textBox()!).getByRole("button", { name: "Done" }));
    expect(focus.focused).not.toContain(editor());
    await act(async () => {});
    focus.focused.length = 0;
    focus.runFrames();
    expect(focus.focused).toEqual([editor()]);
  } finally {
    focus.restore();
  }
  expect(textBox()).toBeNull();
  const comment = screen.getByRole("textbox", { name: "Comment 1" });
  expect(comment).toHaveProperty("value", "Button is cut off");
  // The sheet's field only shows the text, so no keyboard rises over the image.
  expect(comment).toHaveProperty("readOnly", true);
  expect(document.activeElement).toBe(editor());
  // Done with nothing changed adds no step. A box opened right after Done stays open.
  fireEvent.click(comment);
  await screen.findByRole("dialog", { name: "Edit Comment 1" });
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
  expect(textBox()).not.toBeNull();
  // A history move that lands on the box's own entry, such as forward, keeps it open.
  act(() => void window.dispatchEvent(new PopStateEvent("popstate")));
  expect(textBox()).not.toBeNull();
  fireEvent.click(within(textBox()!).getByRole("button", { name: "Done" }));
  // Done was one step: undo empties the comment and keeps the pin.
  fireEvent.keyDown(editor(), { key: "z", ctrlKey: true });
  expect(comment).toHaveProperty("value", "");
  expect(shapes(svg)).toHaveLength(1);
});

test("on a phone, tapping a field opens it; Cancel, Escape and back discard only that edit", async () => {
  coarse = true;
  render();
  const svg = await openImage();
  tool("Numbered comment");
  await press(svg, { x: 20, y: 20 });
  const first = await screen.findByRole("dialog", { name: "Edit Comment 1" });
  fireEvent.change(first.querySelector("textarea")!, { target: { value: "Kept" } });
  fireEvent.click(within(textBox()!).getByRole("button", { name: "Done" }));
  const comment = screen.getByRole("textbox", { name: "Comment 1" });

  const discardWith = async (discard: () => void) => {
    fireEvent.click(comment);
    const box = await screen.findByRole("dialog", { name: "Edit Comment 1" });
    const field = box.querySelector("textarea")!;
    expect(field.value).toBe("Kept");
    fireEvent.change(field, { target: { value: "Thrown away" } });
    // Focus goes back to the field that opened the box, a frame after it closes.
    const focus = controlFocus();
    try {
      discard();
      expect(focus.focused).not.toContain(comment);
      await act(async () => {});
      expect(textBox()).toBeNull();
      focus.focused.length = 0;
      focus.runFrames();
      expect(focus.focused).toEqual([comment]);
    } finally {
      focus.restore();
    }
    expect(comment).toHaveProperty("value", "Kept");
    expect(document.activeElement).toBe(comment);
  };
  await discardWith(() =>
    fireEvent.click(within(textBox()!).getByRole("button", { name: "Cancel" })),
  );
  await discardWith(() => fireEvent.keyDown(document.activeElement!, { key: "Escape" }));
  // Back: the page leaves the box's history entry. (jsdom's own back lands on its timers, late.)
  await discardWith(() => {
    window.history.replaceState({ ...window.history.state, ksAnnotatorTextBox: undefined }, "");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  // The editor stays open, its work intact.
  expect(annotateRequest()).not.toBeNull();
  expect(shapes(svg)).toHaveLength(1);
  // Closing the editor gives back the history entry the text box took.
  fireEvent.click(comment);
  await screen.findByRole("dialog", { name: "Edit Comment 1" });
  fireEvent.click(within(textBox()!).getByRole("button", { name: "Done" }));
  expect(window.history.state?.ksAnnotatorTextBox).toBeDefined();
  act(() => closeAnnotator());
  await waitFor(() => expect(window.history.state?.ksAnnotatorTextBox).toBeUndefined());
});

test("on a phone, the prompt and a new text mark are typed in the text box", async () => {
  coarse = true;
  const { slot } = render();
  const svg = await openImage();
  tool("Text");
  await press(svg, { x: 5, y: 5 });
  const box = await screen.findByRole("dialog", { name: "Edit Text" });
  const textField = box.querySelector("textarea")!;
  // "Text" is selected, so typing replaces it.
  await waitFor(() => expect([textField.selectionStart, textField.selectionEnd]).toEqual([0, 4]));
  fireEvent.change(textField, { target: { value: "Too dark" } });
  fireEvent.click(within(textBox()!).getByRole("button", { name: "Done" }));
  expect(svg.textContent).toContain("Too dark");

  const prompt = screen.getByRole("textbox", { name: "Prompt" });
  fireEvent.click(prompt);
  const promptBox = await screen.findByRole("dialog", { name: "Edit Prompt" });
  fireEvent.change(promptBox.querySelector("textarea")!, { target: { value: "Fix it" } });
  fireEvent.click(within(textBox()!).getByRole("button", { name: "Done" }));
  expect(prompt).toHaveProperty("value", "Fix it");
  await waitFor(() => expect(document.activeElement).toBe(prompt));

  fireEvent.click(screen.getByRole("button", { name: "Add to composer" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());
  expect(slot.inspection.composer.draft.text).toContain("Fix it");
});

test("with a mouse, fields stay editable in place and no text box opens", async () => {
  render();
  const svg = await openImage();
  tool("Numbered comment");
  await press(svg, { x: 20, y: 20 });
  const comment = screen.getByRole("textbox", { name: "Comment 1" });
  expect(comment).toHaveProperty("readOnly", false);
  fireEvent.click(comment);
  expect(textBox()).toBeNull();
});

test("on a phone, back after Done asks once, then closes the editor and stays on the thread", async () => {
  coarse = true;
  seedThreadPage();
  render();
  const svg = await openImage();
  tool("Numbered comment");
  await press(svg, { x: 20, y: 20 });
  done();
  // The editor keeps the box's entry, a copy of the router's state with its mark.
  expect(window.history.state).toEqual({ key: "thread", idx: 1, ksAnnotatorTextBox: true });

  await goBack();
  expect(annotateRequest()).not.toBeNull();
  expect(screen.getByRole("alert").textContent).toContain("Go back again");
  expect(window.history.state).toEqual({ key: "thread", idx: 1, ksAnnotatorTextBox: true });

  await goBack();
  expect(annotateRequest()).toBeNull();
  expect(window.location.pathname).toBe("/thread");
  expect(window.history.state).toEqual({ key: "thread", idx: 1 });
});

test("on a phone, back after Cancel closes an editor with nothing to lose", async () => {
  coarse = true;
  seedThreadPage();
  render();
  await openImage();
  fireEvent.click(screen.getByRole("textbox", { name: "Prompt" }));
  fireEvent.click(within(textBox()!).getByRole("button", { name: "Cancel" }));
  await goBack();
  expect(annotateRequest()).toBeNull();
  expect(window.location.pathname).toBe("/thread");
});

test("on a phone, back in the box closes only the box; the next back reaches the editor", async () => {
  coarse = true;
  seedThreadPage();
  render();
  const svg = await openImage();
  tool("Numbered comment");
  await press(svg, { x: 20, y: 20 });
  await goBack();
  expect(textBox()).toBeNull();
  expect(window.history.state?.ksAnnotatorTextBox).toBe(true);
  await goBack();
  expect(screen.getByRole("alert").textContent).toContain("Go back again");
});

test("closing the editor gives back only an entry it took", async () => {
  coarse = true;
  seedThreadPage();
  render();
  await openImage();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(window.location.pathname).toBe("/thread");
  expect(window.history.state).toEqual({ key: "thread", idx: 1 });
});

test("the back an editor gives as it closes can't close the next one", async () => {
  coarse = true;
  seedThreadPage();
  render();
  await openImage();
  fireEvent.click(screen.getByRole("textbox", { name: "Prompt" }));
  done();
  // Closing gives the entry back; the next image opens before that step lands.
  act(() => {
    closeAnnotator();
    openAnnotator({ src: SRC, alt: "next.png" });
  });
  const next = annotateRequest();
  await waitFor(() => expect(window.history.state?.ksAnnotatorTextBox).toBeUndefined());
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(annotateRequest()).toBe(next);
});

test("on a phone, fields say they open the editor, and open from the keyboard too", async () => {
  coarse = true;
  render();
  const svg = await openImage();
  tool("Numbered comment");
  await press(svg, { x: 20, y: 20 });
  expect(within(textBox()!).getByRole("textbox")).toHaveProperty("maxLength", 500);
  done();
  const comment = screen.getByRole("textbox", { name: "Comment 1" });
  const prompt = screen.getByRole("textbox", { name: "Prompt" });
  for (const field of [comment, prompt]) {
    expect(field.getAttribute("aria-haspopup")).toBe("dialog");
    // No keyboard rises for a field that only opens the editor.
    expect(field.getAttribute("inputmode")).toBe("none");
    // The edit glyph sits in the field's corner.
    expect(field.parentElement!.querySelector("[aria-hidden]")).not.toBeNull();
  }

  // Focusing a comment selects its pin, so Delete removes it.
  tool("Select and move");
  await press(svg, { x: 90, y: 45 }); // empty: deselects
  expect(screen.getByRole("button", { name: "Delete selected" })).toHaveProperty("disabled", true);
  act(() => comment.focus());
  expect(screen.getByRole("button", { name: "Delete selected" })).toHaveProperty("disabled", false);

  fireEvent.keyDown(comment, { key: "Enter" });
  // What the field announces opening is what opens: a dialog, named for the field.
  expect(screen.getByRole("dialog", { name: "Edit Comment 1" })).toBe(textBox()!);
  fireEvent.click(within(textBox()!).getByRole("button", { name: "Cancel" }));
  fireEvent.keyDown(prompt, { key: " " });
  expect(screen.getByRole("dialog", { name: "Edit Prompt" })).toBe(textBox()!);
  expect(within(textBox()!).getByRole("textbox")).toHaveProperty("maxLength", 4000);
});

test("on a phone, Done on emptied text removes the mark; Done keeps text inside the image", async () => {
  coarse = true;
  render();
  const svg = await openImage();
  tool("Text");
  await press(svg, { x: 5, y: 30 });
  const field = within(textBox()!).getByRole("textbox");
  expect(field).toHaveProperty("maxLength", 200);
  fireEvent.change(field, { target: { value: "" } });
  done();
  expect(shapes(svg)).toHaveLength(0);

  await press(svg, { x: 5, y: 30 });
  fireEvent.change(within(textBox()!).getByRole("textbox"), { target: { value: "one\ntwo" } });
  done();
  // Two 25px lines fill the 50px image only from its top; left at y 30, the second falls off it.
  const baselines = [...svg.querySelectorAll("text")].map((line) => Number(line.getAttribute("y")));
  expect(baselines).toHaveLength(2);
  for (const y of baselines) expect(y).toBeLessThanOrEqual(IMAGE.height);
});

test("on a touch screen, Escape's warning names Escape, and Escape never leaves the thread", async () => {
  coarse = true;
  seedThreadPage();
  render();
  const svg = await openImage();
  await press(svg, { x: 10, y: 10 }, { x: 60, y: 40 });
  escape(); // clears the selection
  escape(); // asks before discarding
  // No text box took a history entry, so back would leave the thread: the warning must not say it.
  expect(screen.getByRole("alert").textContent).toBe(
    "Press Esc again or Cancel to discard your annotations.",
  );
  escape(); // discards
  await waitFor(() => expect(annotateRequest()).toBeNull());
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(window.location.pathname).toBe("/thread");
  expect(window.history.state).toEqual({ key: "thread", idx: 1 });
});
