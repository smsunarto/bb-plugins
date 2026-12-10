import { afterEach, beforeAll, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import type { PluginComposerScope } from "@get-bb/plugin-sdk/app";

installDom();
const { act, fireEvent, screen, waitFor, within } = await import("@testing-library/react");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { AnnotatorOverlay } = await import("../src/app/image-annotator/Annotator.tsx");
const { annotateRequest, annotateTarget, closeAnnotator, openAnnotator } =
  await import("../src/app/image-annotator/request.ts");
const { COLOR_HEX } = await import("../src/app/image-annotator/model.ts");
// The editor lazy-loads its canvas; load it up front so no test waits on the first import.
await import("../src/app/image-annotator/Stage.tsx");
const { Konva } = await import("konva/lib/Core");
const { CanvasRenderingContext2D: CanvasContext } = await import("canvas");
type Group = import("konva/lib/Group").Group;
type KonvaShape = import("konva/lib/Shape").Shape;
type KonvaRect = import("konva/lib/shapes/Rect").Rect;
type KonvaCircle = import("konva/lib/shapes/Circle").Circle;
type KonvaText = import("konva/lib/shapes/Text").Text;
type Transformer = import("konva/lib/shapes/Transformer").Transformer;

/** A 1×1 PNG; the stubbed bitmap reports it as 100×50 so client and image pixels match. */
const SRC =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const IMAGE = { width: 100, height: 50 };

/** Where the stage's frame and image sit, and the pointer kind; tests that move them reset them after. */
let frameSize = { ...IMAGE };
let stageBox = { left: 0, top: 0, ...IMAGE };
let coarse = false;
/** Whether the screen has room for the floating layout. */
let wide = false;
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
  target["createImageBitmap"] = async () => {
    const bitmap = document.createElement("canvas");
    bitmap.width = IMAGE.width;
    bitmap.height = IMAGE.height;
    return Object.assign(bitmap, { close() {} });
  };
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
      if (query === "(pointer: coarse)") return coarse;
      return query.startsWith("(min-width: 900px)") && wide;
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
    return this.hasAttribute("data-annotation-surface")
      ? ({ ...stageBox } as DOMRect)
      : rect.call(this);
  };
  // jsdom draws with the `canvas` package; record each line of text with its baseline on the canvas.
  const fillText = CanvasContext.prototype.fillText;
  CanvasContext.prototype.fillText = function (text: string, x: number, y: number) {
    const { f, d } = this.getTransform();
    burned.push({ text, y: f + d * y });
    fillText.call(this, text, x, y);
  };
});

afterEach(async () => {
  act(() => closeAnnotator());
  // The closed editor gives back its text box's history entry a moment later.
  await waitFor(() => expect(window.history.state?.ksAnnotatorTextBox).toBeUndefined());
  // Tests that seed history leave on their own entry; the next test starts on a fresh one.
  window.history.pushState(null, "", "/");
  frameSize = { ...IMAGE };
  stageBox = { left: 0, top: 0, ...IMAGE };
  coarse = false;
  wide = false;
  burned = [];
});

type Upload = { projectId: string; filename: string; type: string };

function render({
  upload,
  scope = { kind: "thread", threadId: "thr_1", projectId: "proj_1", environmentId: null },
  context = { projectId: "proj_1", threadId: "thr_1" },
}: {
  upload?: (args: { projectId: string; clientFile: Blob; filename: string }) => Promise<unknown>;
  scope?: PluginComposerScope;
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
    const stage = document.querySelector("[data-annotation-surface]");
    if (!stage || !Konva.stages.length) throw new Error("annotator not ready");
    return stage;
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
/**
 * Checks focus is on `element`. A failed `expect` prints the elements it compares, and from them
 * the editor's whole canvas scene, which takes seconds per failed poll; this prints a name instead.
 */
function expectFocus(element: Element) {
  const active = document.activeElement;
  const name = active
    ? `${active.tagName.toLowerCase()} ${active.getAttribute("aria-label") ?? ""}`.trim()
    : "nothing";
  expect(active === element ? "focused" : `focus is on ${name}`).toBe("focused");
}
/** The editor's canvas layer: every grab area, then every mark above them, then the drawing preview. */
const layer = () => Konva.stages.at(-1)!.getLayers()[0]!;
const groupsOf = (index: number) =>
  (layer().getChildren()[index] as Group).getChildren() as Group[];
/** The marks drawn, bottom to top. */
const marks = () => groupsOf(1);
/** The invisible grab areas, all beneath the marks: a rectangle's edge band and a pin's ring. */
const grabAreas = () => groupsOf(0).flatMap((group) => group.getChildren() as KonvaShape[]);
const ofKind = <T extends KonvaShape>(nodes: readonly KonvaShape[], kind: string) =>
  nodes.filter((node) => node.getClassName() === kind) as T[];
/** Every text the marks draw. */
const drawnText = () =>
  marks()
    .flatMap((mark) => ofKind<KonvaText>(mark.getChildren() as KonvaShape[], "Text"))
    .map((text) => text.text())
    .join(" ");
/** The rectangle mark as drawn, in image pixels. */
function outline() {
  for (const mark of marks()) {
    const rect = ofKind<KonvaRect>(mark.getChildren() as KonvaShape[], "Rect").find((node) =>
      Object.values(COLOR_HEX).includes(node.stroke() as never),
    );
    if (rect)
      return {
        x: mark.x(),
        y: mark.y(),
        width: rect.width(),
        height: rect.height(),
        stroke: rect.stroke(),
      };
  }
  throw new Error("no rectangle drawn");
}
/** The width of a rectangle's grab band. */
const edgeBand = () => ofKind<KonvaRect>(grabAreas(), "Rect")[0]!.hitStrokeWidth() as number;
/** The pins' grab rings, in pin order. */
const pinRings = () => ofKind<KonvaCircle>(grabAreas(), "Circle");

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
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
  const comment = await screen.findByRole("textbox", { name: "Comment 1" });
  await waitFor(() => expectFocus(comment));

  escape(); // leaves the field for the editor
  expectFocus(editor());
  // Marked modal, so page-wide key handlers (vimium's Escape sequences) leave its keys alone.
  expect(editor().getAttribute("aria-modal")).toBe("true");
  escape(); // clears the selection
  expect(annotateRequest()).not.toBeNull();
  escape(); // asks before discarding
  expect(screen.getByRole("alert").textContent).toContain("Discard");

  // Drawing again withdraws the warning: the next Escape asks afresh.
  tool("Rectangle");
  await press(stage, { x: 40, y: 10 }, { x: 80, y: 40 });
  expect(screen.queryByRole("alert")).toBeNull();
  escape(); // clears the new rectangle's selection
  escape(); // asks again
  expect(screen.getByRole("alert").textContent).toContain("Discard");
  escape(); // discards
  await waitFor(() => expect(annotateRequest()).toBeNull());

  await openImage();
  expect(screen.queryByRole("textbox", { name: "Comment 1" })).toBeNull();
});

test("on a wide screen the toolbar and panel float with the image, and work the same", async () => {
  wide = true;
  render();
  const stage = await openImage();
  // The image keeps its own size, and the toolbar and panel are placed with it, not the screen.
  const box = stage.closest<HTMLElement>("[style]")!;
  // The image keeps its size inside its 7px card.
  expect(box.style.width).toBe(`${IMAGE.width + 14}px`);
  expect(box.contains(screen.getByRole("toolbar"))).toBe(true);
  expect(box.contains(screen.getByRole("button", { name: "Cancel" }))).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Rectangle" }));
  await press(stage, { x: 10, y: 10 }, { x: 60, y: 40 });
  expect(marks()).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(marks()).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());
});

test("an image whose size the opener knows holds its exact room while it loads: nothing moves", async () => {
  wide = true;
  render();
  act(() => openAnnotator({ src: SRC, alt: "shot.png", size: IMAGE }));
  // Before the image loads, the placeholder already has the loaded image's box.
  const placeholder = screen.getByText("Loading image…").closest<HTMLElement>("[style]")!;
  expect(placeholder.style.width).toBe(`${IMAGE.width + 14}px`);
  const stage = await waitFor(() => {
    const found = document.querySelector("[data-annotation-surface]");
    if (!found) throw new Error("not ready");
    return found;
  });
  expect(stage.closest<HTMLElement>("[style]")!.style.width).toBe(`${IMAGE.width + 14}px`);
});

test("the discard warning shows below Cancel, so a second press lands on the same spot", async () => {
  wide = true;
  render();
  const stage = await openImage();
  tool("Rectangle");
  await press(stage, { x: 10, y: 10 }, { x: 60, y: 40 });
  const cancel = screen.getByRole("button", { name: "Cancel" });
  fireEvent.click(cancel);
  const warning = screen.getByRole("alert");
  const discard = screen.getByRole("button", { name: "Discard" });
  expect(discard).toBe(cancel);
  expect(discard.compareDocumentPosition(warning) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("Cancel works while the image is still loading", async () => {
  const target = globalThis as Record<string, unknown>;
  const decode = target["createImageBitmap"];
  target["createImageBitmap"] = () => new Promise(() => {});
  try {
    render();
    for (const layout of [false, true]) {
      wide = layout;
      act(() => openAnnotator({ src: SRC, alt: "shot.png" }));
      await screen.findByText("Loading image…");
      expect(screen.getByRole("button", { name: "Add to composer" })).toHaveProperty(
        "disabled",
        true,
      );
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(annotateRequest()).toBeNull());
    }
  } finally {
    target["createImageBitmap"] = decode;
  }
});

test("keys on the canvas place, move and resize marks; a held arrow is one undo step", async () => {
  render();
  const stage = (await openImage()) as HTMLElement;
  const key = (name: string, options: { shiftKey?: boolean; altKey?: boolean } = {}) => {
    stage.focus();
    fireEvent.keyDown(stage, { key: name, ...options });
  };
  tool("Numbered comment");
  key("Enter");
  expect(marks()).toHaveLength(1);
  expect(marks()[0]!.position()).toEqual({ x: 50, y: 25 });
  expect(screen.getByRole("status").textContent).toBe("Comment 1 added");
  key("ArrowRight");
  key("ArrowRight");
  key("ArrowDown", { shiftKey: true });
  expect(marks()[0]!.position()).toEqual({ x: 52, y: 35 });
  fireEvent.click(screen.getByRole("button", { name: "Undo" }));
  expect(marks()[0]!.position()).toEqual({ x: 50, y: 25 });

  tool("Rectangle");
  key("Enter");
  const box = () => ofKind<KonvaShape>(marks()[0]!.getChildren() as KonvaShape[], "Rect")[0]!;
  expect([box().width(), box().height()]).toEqual([20, 10]);
  key("ArrowRight", { altKey: true });
  key("ArrowDown", { altKey: true, shiftKey: true });
  expect([box().width(), box().height()]).toEqual([21, 20]);
  expect(screen.getByRole("status").textContent).toBe("Rectangle 1 added");
  // The rectangle's Delete key works from the canvas, and says what it removed.
  key("Delete");
  expect(screen.getByRole("status").textContent).toBe("Rectangle 1 removed");
});

test("two fingers zoom and pan; the first finger's mark is dropped, and taps land through the zoom", async () => {
  render();
  const stage = await openImage();
  const finger = (pointerId: number, point: { x: number; y: number }) => ({
    ...at(point, pointerId),
    pointerType: "touch",
  });
  tool("Numbered comment");
  fireEvent.pointerDown(stage, finger(1, { x: 40, y: 25 }));
  fireEvent.pointerDown(stage, finger(2, { x: 60, y: 25 }));
  fireEvent.pointerMove(stage, finger(1, { x: 30, y: 25 }));
  fireEvent.pointerMove(stage, finger(2, { x: 70, y: 25 }));
  fireEvent.pointerUp(stage, finger(1, { x: 30, y: 25 }));
  fireEvent.pointerUp(stage, finger(2, { x: 70, y: 25 }));
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  expect(marks()).toHaveLength(0);
  // The fingers spread twice as far about (50, 25): twice the size, that point kept in place.
  expect([layer().scaleX(), layer().x(), layer().y()]).toEqual([2, -50, -25]);
  await press(stage, { x: 10, y: 10 });
  expect(marks()[0]!.position()).toEqual({ x: 30, y: 17.5 });

  fireEvent.click(screen.getByRole("button", { name: /^Zoom 200%/ }));
  expect([layer().scaleX(), layer().x(), layer().y()]).toEqual([1, 0, 0]);
  fireEvent.wheel(stage, { ctrlKey: true, deltaY: -200, clientX: 0, clientY: 0 });
  expect(layer().scaleX()).toBeCloseTo(Math.E);
  expect(layer().x()).toBe(0);
});

test("the panel lists every mark; a rectangle is selected from its row and moved by keys", async () => {
  render();
  const stage = (await openImage()) as HTMLElement;
  await press(stage, { x: 10, y: 10 }, { x: 60, y: 40 });
  tool("Text");
  // Clear of the selected rectangle's handles.
  await press(stage, { x: 85, y: 30 });
  const list = within(screen.getByRole("region", { name: "Marks" }));
  expect(list.getByRole("textbox", { name: "Text 1" })).toHaveProperty("value", "Text");
  const rectangle = list.getByRole("button", { name: "Rectangle 1" });
  fireEvent.click(rectangle);
  expect(rectangle.getAttribute("aria-pressed")).toBe("true");
  stage.focus();
  fireEvent.keyDown(stage, { key: "ArrowRight" });
  expect(marks()[0]!.x()).toBe(11);
  fireEvent.click(list.getByRole("button", { name: "Delete rectangle 1" }));
  expect(marks()).toHaveLength(1);
  expect(screen.getByRole("status").textContent).toBe("Rectangle 1 removed");
});

test("on a phone the text box is one row at the bottom, with the editor still in view", async () => {
  coarse = true;
  render();
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
  const box = textBox()!;
  // Cancel, the field, then Done, as the prompt bar is; no label or crop takes the screen.
  const [cancel, done_] = within(box).getAllByRole("button");
  const field = within(box).getByRole("textbox", { name: "Comment 1" });
  expect(cancel!.getAttribute("aria-label")).toBe("Cancel");
  expect(done_!.getAttribute("aria-label")).toBe("Done");
  expect(cancel!.compareDocumentPosition(field) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(field.compareDocumentPosition(done_!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(box.querySelector("label, canvas")).toBeNull();
  // The image stays behind the box, its new pin selected.
  expect(stage.isConnected).toBe(true);
  done();
});

test("on a phone the text box takes focus and selects once; a re-render leaves the caret alone", async () => {
  coarse = true;
  render();
  const stage = await openImage();
  tool("Text");
  await press(stage, { x: 85, y: 30 });
  const field = within(textBox()!).getByRole("textbox") as HTMLTextAreaElement;
  await waitFor(() => expectFocus(field));
  expect([field.selectionStart, field.selectionEnd]).toEqual([0, 4]);
  // The user places the caret, then iOS blurs the field as its keyboard settles and bb re-renders.
  field.setSelectionRange(2, 2);
  act(() => field.blur());
  fireEvent.change(field, { target: { value: "Te" } });
  expect(document.activeElement).not.toBe(field);
  expect(field.selectionStart).toBe(field.selectionEnd);
});

test("on a phone the editor keeps its height while the text box is open, so the keyboard covers it", async () => {
  coarse = true;
  render();
  const stage = await openImage();
  const chrome = stage
    .closest<HTMLElement>("[class*='size-full'][class]")!
    .closest<HTMLElement>("[role=dialog] > div:not(.sr-only)")!;
  expect(chrome.style.height).toBe("");
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
  expect(textBox()).not.toBeNull();
  expect(chrome.style.height).toMatch(/px$/);
  done();
  expect(chrome.style.height).toBe("");
});

test("on a phone the editor is one-row bars around the image, with no labels", async () => {
  coarse = true;
  render();
  const stage = await openImage();
  // The colours fold into one button, so the toolbar keeps to one row.
  expect(screen.queryByRole("radio", { name: "Red" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Colour: Red" }));
  fireEvent.click(await screen.findByRole("radio", { name: "Yellow" }));
  expect(await screen.findByRole("button", { name: "Colour: Yellow" })).toBeTruthy();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
  done();
  // The prompt is named but shows no label; no mark list or target line takes the screen.
  expect(screen.getByRole("textbox", { name: "Prompt" })).toBeTruthy();
  expect(screen.queryByText("Prompt")).toBeNull();
  expect(screen.queryByRole("region", { name: "Marks" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Comment 1" })).toBeNull();
  expect(screen.queryByText("To")).toBeNull();
  // With no list, a tap on the selected pin opens its comment.
  tool("Select and move");
  await press(stage, { x: 20, y: 20 });
  expect(await screen.findByRole("dialog", { name: "Edit Comment 1" })).toBeTruthy();
  done();
  // Cancel is one icon until it would discard; then it names itself.
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("button", { name: "Discard" })).toBeTruthy();
});

test("the dividers in the tools and colour rows run the rows' full height", async () => {
  // The kit's vertical rule stretches across its row; a height or self-* class stops it short.
  const stretches = (row: Element | null) => {
    const dividers = [...(row?.querySelectorAll(':scope > [data-slot="separator"]') ?? [])];
    expect(dividers).toHaveLength(1);
    for (const divider of dividers) {
      expect(divider.getAttribute("data-orientation")).toBe("vertical");
      expect(divider.className).not.toMatch(/(^|\s)(h-|max-h-|self-)/);
    }
  };
  coarse = true;
  render();
  await openImage();
  stretches(screen.getByRole("toolbar"));
  fireEvent.click(screen.getByRole("button", { name: "Colour: Red" }));
  const back = await screen.findByRole("button", { name: "Back to tools" });
  stretches(back.parentElement);
});

test("Cancel discards without writing anything", async () => {
  const { slot } = render({ upload: () => Promise.reject(new Error("must not upload")) });
  const stage = await openImage();
  await press(stage, { x: 10, y: 10 }, { x: 60, y: 40 });
  expect(marks()).toHaveLength(1);
  // With work on the image, Cancel asks first and becomes Discard.
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.getByRole("alert").textContent).toBe(
    "Your annotations haven't been added. Discard them?",
  );
  expect(annotateRequest()).not.toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());
  expect(slot.inspection.sdkCalls).toEqual([]);
  expect(slot.inspection.composer.draft.text).toBe("Context first");
});

test("rectangles and text can be moved, recoloured, deleted and undone", async () => {
  render();
  const stage = await openImage();
  await press(stage, { x: 10, y: 10 }, { x: 60, y: 40 });
  tool("Text");
  await press(stage, { x: 85, y: 5 }); // clear of the new rectangle's corner handle
  fireEvent.change(await screen.findByDisplayValue("Text"), { target: { value: "Too dark" } });
  expect(drawnText()).toContain("Too dark");
  expect(marks()).toHaveLength(2);

  tool("Select and move");
  const box = outline;
  // The text wraps across the image's top, over the rectangle; its lower edges are clear of it.
  await press(stage, { x: 60, y: 38 }, { x: 80, y: 43 });
  expect(box().x).toBe(30);
  // Dragged far off the image, it stops at the edge.
  // Clear of the bottom edge's resize handle, which the selected rectangle now has.
  await press(stage, { x: 38, y: 45 }, { x: 508, y: 45 });
  expect(box().x).toBe(IMAGE.width - 50);

  // With the next mark set to blue, the swatches still show the selected red mark's colour.
  const blue = screen.getByRole("radio", { name: "Blue" });
  await press(stage, { x: 10, y: 45 }); // empty: deselects
  fireEvent.click(blue);
  await press(stage, { x: 50, y: 45 }); // selects the rectangle
  expect(screen.getByRole("radio", { name: "Red" })).toHaveProperty("checked", true);
  expect(blue).toHaveProperty("checked", false);
  fireEvent.click(blue); // recolours it
  expect(box().stroke).toBe(COLOR_HEX.blue);

  fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
  expect(marks()).toHaveLength(1);
  tool("Undo");
  expect(marks()).toHaveLength(2);
  tool("Undo"); // the recolour
  expect(box().stroke).toBe(COLOR_HEX.red);
  tool("Undo"); // the second move
  expect(box().x).toBe(30);
  tool("Redo");
  expect(box().x).toBe(IMAGE.width - 50);
  expect(drawnText()).toContain("Too dark");
});

test("a second finger neither moves nor ends the first finger's drawing", async () => {
  render();
  const stage = await openImage();
  fireEvent.pointerDown(stage, at({ x: 10, y: 10 }, 1));
  fireEvent.pointerDown(stage, at({ x: 90, y: 45 }, 2));
  fireEvent.pointerMove(stage, at({ x: 90, y: 45 }, 2));
  fireEvent.pointerUp(stage, at({ x: 90, y: 45 }, 2));
  fireEvent.pointerCancel(stage, at({ x: 90, y: 45 }, 2));
  expect(marks()).toHaveLength(0);
  fireEvent.pointerMove(stage, at({ x: 40, y: 30 }, 1));
  fireEvent.pointerUp(stage, at({ x: 40, y: 30 }, 1));
  expect(marks()).toHaveLength(1);
  const drawn = outline();
  expect([drawn.width, drawn.height]).toEqual([30, 20]);
});

test("a finger's press leaves the field for the canvas, so the editor's shortcuts still work", async () => {
  render();
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
  const comment = await screen.findByRole("textbox", { name: "Comment 1" });
  await waitFor(() => expectFocus(comment));

  tool("Rectangle");
  const touch = (point: { x: number; y: number }) => ({ ...at(point), pointerType: "touch" });
  // Clear of the pin's grab ring, so the press draws rather than moves the pin.
  fireEvent.pointerDown(stage, touch({ x: 45, y: 10 }));
  expectFocus(stage);
  fireEvent.pointerMove(stage, touch({ x: 80, y: 40 }));
  fireEvent.pointerUp(stage, touch({ x: 80, y: 40 }));
  await act(() => new Promise((resolve) => requestAnimationFrame(resolve)));
  expect(marks()).toHaveLength(2);
  expectFocus(stage);

  fireEvent.keyDown(document.activeElement!, { key: "z", ctrlKey: true });
  expect(marks()).toHaveLength(1);
});

test("a press outside the editor keeps it open", async () => {
  render();
  const stage = await openImage();
  await press(stage, { x: 10, y: 10 }, { x: 60, y: 40 });
  // Radix dismisses on the click that follows a press outside.
  fireEvent.pointerDown(document.body, { button: 0, pointerType: "mouse" });
  fireEvent.pointerUp(document.body, { button: 0, pointerType: "mouse" });
  fireEvent.click(document.body);
  await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
  expect(annotateRequest()).not.toBeNull();
  expect(marks()).toHaveLength(1);
});

test("typing is kept when the next press goes to the image or a button, with no blur first", async () => {
  const { slot } = render();
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
  tool("Rectangle");
  const comment = () => screen.getByRole("textbox", { name: "Comment 1" });
  fireEvent.change(await screen.findByRole("textbox", { name: "Comment 1" }), {
    target: { value: "Button is cut off" },
  });
  // A press on the image while the field stays mounted and focused: the typing becomes its own
  // undo step, before the rectangle, so undoing the rectangle keeps it.
  await press(stage, { x: 40, y: 5 }, { x: 90, y: 30 });
  expect(marks()).toHaveLength(2);
  fireEvent.keyDown(stage, { key: "z", ctrlKey: true });
  expect(marks()).toHaveLength(1);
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
  const stage = await openImage();
  await press(stage, { x: 10, y: 10 }, { x: 60, y: 40 });
  fireEvent.click(screen.getByRole("button", { name: "Add to composer" }));
  await waitFor(() => expect(finish).toBeDefined());
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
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
  const stage = await openImage();
  fireEvent.pointerDown(stage, at({ x: 10, y: 10 }));
  // As when a press leaves a field and the page reflows: the image is now 20px lower and half as big.
  stageBox = { left: 0, top: 20, width: IMAGE.width / 2, height: IMAGE.height / 2 };
  fireEvent.pointerMove(stage, at({ x: 30, y: 40 }));
  fireEvent.pointerUp(stage, at({ x: 30, y: 40 }));
  // The far corner is under the pointer: client (30, 40) is image (60, 40) in the new layout.
  const { x, y, width, height } = outline();
  expect([x, y, width, height]).toEqual([10, 10, 50, 30]);
});

test("Escape in a field hands keys back to the editor: undo works and what is sent is what is shown", async () => {
  const { slot } = render();
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
  const comment = await screen.findByRole("textbox", { name: "Comment 1" });
  fireEvent.change(comment, { target: { value: "yellow-pin extra words" } });
  fireEvent.keyDown(comment, { key: "Escape" });
  expectFocus(editor());
  fireEvent.keyDown(document.activeElement!, { key: "z", ctrlKey: true });
  expect(screen.getByRole("textbox", { name: "Comment 1" })).toHaveProperty("value", "");
  fireEvent.click(screen.getByRole("button", { name: "Add to composer" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());
  expect(slot.inspection.composer.draft.text).not.toContain("yellow-pin");
});

test("on a touch screen, Select makes marks finger-sized; drawing tools still place marks", async () => {
  coarse = true;
  frameSize = { width: IMAGE.width / 2, height: IMAGE.height / 2 };
  stageBox = { left: 0, top: 0, ...frameSize };
  render();
  const stage = await openImage();
  // Image pixels are twice the client pixels here. Pin 1 at (30,26), then a rectangle around it,
  // (4,4)–(96,48), drawn after it. Each new pin opens the text box; Done closes it.
  tool("Numbered comment");
  await press(stage, { x: 15, y: 13 });
  done();
  expect(textBox()).toBeNull();
  tool("Rectangle");
  await press(stage, { x: 2, y: 2 }, { x: 48, y: 24 });
  expect(marks()).toHaveLength(2);

  // With the comment tool, a tap inside the rectangle places pin 2; the rectangle stays put.
  tool("Numbered comment");
  await press(stage, { x: 33, y: 13 });
  expect(marks()).toHaveLength(3);
  done();
  expect(textBox()).toBeNull();
  expect(outline().x).toBe(4);
  expect(edgeBand()).toBeLessThan(44);

  // Under Select, 44 CSS pixels: 88 image pixels at half size.
  tool("Select and move");
  expect(edgeBand()).toBe(88);
  expect(pinRings().map((ring) => ring.radius())).toEqual([44, 44]);
  // Pin 1's badge sits inside the rectangle's band and pin 2's ring; a press on it moves pin 1.
  await press(stage, { x: 15, y: 13 }, { x: 20, y: 13 });
  expect(outline().x).toBe(4);
  expect(pinRings().map((ring) => ring.getParent()!.x())).toEqual([40, 66]);
});

test("a selected rectangle gets resize handles; a resize is one step and keeps the far corner", async () => {
  render();
  const stage = await openImage();
  await press(stage, { x: 10, y: 10 }, { x: 60, y: 40 });
  const handles = layer().findOne<Transformer>("Transformer")!;
  expect(handles.nodes().map((node) => node.id())).toEqual([marks()[0]!.id()]);
  // The right edge dragged to twice the width, as Konva reports it on release; the image clips it.
  act(() => {
    handles.nodes()[0]!.scaleX(2);
    handles.fire("transformend");
  });
  const { x, y, width, height } = outline();
  expect([x, y, width, height]).toEqual([10, 10, 90, 30]);
  tool("Undo");
  expect(outline().width).toBe(50);

  // A pin has no handles.
  tool("Numbered comment");
  await press(stage, { x: 80, y: 45 });
  expect(handles.nodes()).toEqual([]);
});

test("on a touch screen under Select, each resize handle is a 44px target", async () => {
  coarse = true;
  render();
  const stage = await openImage();
  await press(stage, { x: 10, y: 10 }, { x: 60, y: 40 });
  tool("Select and move");
  const handle = layer().findOne<Transformer>("Transformer")!.findOne<KonvaRect>(".bottom-right")!;
  expect(handle.width() + (handle.hitStrokeWidth() as number)).toBe(44);
});

test("with a mouse, Select keeps marks their drawn size", async () => {
  frameSize = { width: IMAGE.width / 2, height: IMAGE.height / 2 };
  stageBox = { left: 0, top: 0, ...frameSize };
  render();
  const stage = await openImage();
  fireEvent.pointerDown(stage, at({ x: 5, y: 5 }));
  fireEvent.pointerMove(stage, at({ x: 30, y: 20 }));
  fireEvent.pointerUp(stage, at({ x: 30, y: 20 }));
  tool("Select and move");
  expect(edgeBand()).toBeLessThan(44);
});

test("a focused swatch isn't typing: Delete still removes the selected mark", async () => {
  render();
  const stage = await openImage();
  await press(stage, { x: 10, y: 10 }, { x: 60, y: 40 });
  const blue = screen.getByRole("radio", { name: "Blue" });
  blue.focus();
  fireEvent.keyDown(blue, { key: "Delete" });
  expect(marks()).toHaveLength(0);
});

test("text typed and sent without a blur is burned inside the image", async () => {
  render();
  const stage = await openImage();
  tool("Text");
  await press(stage, { x: 5, y: 30 });
  fireEvent.change(await screen.findByDisplayValue("Text"), {
    target: { value: "one\ntwo" },
  });
  // While typing, the editor shows the text where it was placed; from Add on, inside the image.
  burned = [];
  fireEvent.click(screen.getByRole("button", { name: "Add to composer" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());
  // Two 25px lines fill the 50px image only from its top; left at y 30, the second would fall off it.
  // The editor's canvas draws the lines too, at the same place: the burn draws what was shown.
  const lines = burned.filter(({ text }) => text === "one" || text === "two");
  expect(new Set(lines.map(({ text }) => text))).toEqual(new Set(["one", "two"]));
  for (const { y } of lines) expect(y).toBeLessThanOrEqual(IMAGE.height);
});

test("marks draw rectangles, then text, then pins, over every grab area", async () => {
  render();
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 90, y: 10 });
  tool("Text");
  await press(stage, { x: 5, y: 5 });
  tool("Rectangle");
  await press(stage, { x: 50, y: 38 }, { x: 95, y: 48 });
  const [grabs, drawn] = layer().getChildren();
  expect(grabs!.zIndex()).toBeLessThan(drawn!.zIndex());
  expect(grabAreas().map((grab) => grab.getClassName())).toEqual(["Rect", "Circle"]);
  const kinds = marks().map((mark) => {
    const nodes = mark.getChildren() as KonvaShape[];
    return ofKind(nodes, "Circle").length ? "pin" : ofKind(nodes, "Text").length ? "text" : "rect";
  });
  expect(kinds).toEqual(["rect", "text", "pin"]);
});

test("on a touch tablet, a new pin opens the text box; Done saves the comment as one step", async () => {
  coarse = true;
  // A tablet's panel lists the marks; a phone has only the prompt bar.
  wide = true;
  render();
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
  const box = await screen.findByRole("dialog", { name: "Edit Comment 1" });
  const field = box.querySelector("textarea")!;
  await waitFor(() => expectFocus(field));
  // The editor behind the box takes no taps or focus while it is open.
  for (const name of ["Add to composer", "Rectangle"])
    expect(screen.getByRole("button", { name }).closest("[inert]")).not.toBeNull();
  expect(stage.closest("[inert]")).not.toBeNull();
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
  expectFocus(editor());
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
  expect(marks()).toHaveLength(1);
});

test("on a touch tablet, tapping a field opens it; Cancel, Escape and back discard only that edit", async () => {
  coarse = true;
  // A tablet's panel lists the marks; a phone has only the prompt bar.
  wide = true;
  render();
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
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
    expectFocus(comment);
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
  expect(marks()).toHaveLength(1);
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
  const stage = await openImage();
  tool("Text");
  await press(stage, { x: 5, y: 5 });
  const box = await screen.findByRole("dialog", { name: "Edit Text" });
  const textField = box.querySelector("textarea")!;
  // "Text" is selected, so typing replaces it.
  await waitFor(() => expect([textField.selectionStart, textField.selectionEnd]).toEqual([0, 4]));
  fireEvent.change(textField, { target: { value: "Too dark" } });
  fireEvent.click(within(textBox()!).getByRole("button", { name: "Done" }));
  expect(drawnText()).toContain("Too dark");

  const prompt = screen.getByRole("textbox", { name: "Prompt" });
  fireEvent.click(prompt);
  const promptBox = await screen.findByRole("dialog", { name: "Edit Prompt" });
  fireEvent.change(promptBox.querySelector("textarea")!, { target: { value: "Fix it" } });
  fireEvent.click(within(textBox()!).getByRole("button", { name: "Done" }));
  expect(prompt).toHaveProperty("value", "Fix it");
  await waitFor(() => expectFocus(prompt));

  fireEvent.click(screen.getByRole("button", { name: "Add to composer" }));
  await waitFor(() => expect(annotateRequest()).toBeNull());
  expect(slot.inspection.composer.draft.text).toContain("Fix it");
});

test("with a mouse, fields stay editable in place and no text box opens", async () => {
  render();
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
  const comment = screen.getByRole("textbox", { name: "Comment 1" });
  expect(comment).toHaveProperty("readOnly", false);
  fireEvent.click(comment);
  expect(textBox()).toBeNull();
});

test("on a phone, back after Done asks once, then closes the editor and stays on the thread", async () => {
  coarse = true;
  seedThreadPage();
  render();
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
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
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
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

test("on a touch tablet, fields say they open the editor, and open from the keyboard too", async () => {
  coarse = true;
  // A tablet's panel lists the marks; a phone has only the prompt bar.
  wide = true;
  render();
  const stage = await openImage();
  tool("Numbered comment");
  await press(stage, { x: 20, y: 20 });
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
  await press(stage, { x: 90, y: 45 }); // empty: deselects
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
  const stage = await openImage();
  tool("Text");
  await press(stage, { x: 5, y: 30 });
  const field = within(textBox()!).getByRole("textbox");
  expect(field).toHaveProperty("maxLength", 200);
  fireEvent.change(field, { target: { value: "" } });
  done();
  expect(marks()).toHaveLength(0);

  await press(stage, { x: 5, y: 30 });
  fireEvent.change(within(textBox()!).getByRole("textbox"), { target: { value: "one\ntwo" } });
  done();
  // Two 25px lines fill the 50px image only from its top; left at y 30, the second falls off it.
  const [mark] = marks();
  const [text] = ofKind<KonvaText>(mark!.getChildren() as KonvaShape[], "Text");
  expect(text!.text().split("\n")).toHaveLength(2);
  expect(mark!.y() + text!.height()).toBeLessThanOrEqual(IMAGE.height);
});

test("on a touch screen, Escape's warning names Escape, and Escape never leaves the thread", async () => {
  coarse = true;
  seedThreadPage();
  render();
  const stage = await openImage();
  await press(stage, { x: 10, y: 10 }, { x: 60, y: 40 });
  escape(); // clears the selection
  escape(); // asks before discarding
  // No text box took a history entry, so back would leave the thread: the warning must not say it.
  expect(screen.getByRole("alert").textContent).toBe(
    "Press Esc again or Discard to lose your annotations.",
  );
  escape(); // discards
  await waitFor(() => expect(annotateRequest()).toBeNull());
  await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
  expect(window.location.pathname).toBe("/thread");
  expect(window.history.state).toEqual({ key: "thread", idx: 1 });
});
