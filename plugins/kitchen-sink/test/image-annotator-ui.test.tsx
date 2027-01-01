import { afterAll, afterEach, beforeAll, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import type { PluginComposerScope } from "@get-bb/plugin-sdk/app";

installDom();
const { act, cleanup, fireEvent, screen, waitFor, within } = await import("@testing-library/react");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { AnnotatorOverlay } = await import("../src/app/image-annotator/Annotator.tsx");
const { annotateRequest, closeAnnotator, openAnnotator } =
  await import("../src/app/image-annotator/request.ts");
const { COLOR_HEX } = await import("../src/app/image-annotator/model.ts");
// The editor lazy-loads its canvas; load it up front so no test waits on the first import.
await import("../src/app/image-annotator/Stage.tsx");
const { Konva } = await import("konva/lib/Core");
type Group = import("konva/lib/Group").Group;
type KonvaShape = import("konva/lib/Shape").Shape;
type KonvaRect = import("konva/lib/shapes/Rect").Rect;
type KonvaText = import("konva/lib/shapes/Text").Text;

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

// Observe the actual 2D context used by jsdom for both Konva and the exported PNG.
const context = document.createElement("canvas").getContext("2d");
if (!context) throw new Error("The annotator tests require a 2D canvas");
const canvasPrototype: CanvasRenderingContext2D = Object.getPrototypeOf(context);
const fillText = canvasPrototype.fillText;

beforeAll(() => {
  const target = globalThis as Record<string, unknown>;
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
  canvasPrototype.fillText = function (text, x, y, maxWidth) {
    const { f, d } = this.getTransform();
    burned.push({ text, y: f + d * y });
    fillText.call(this, text, x, y, maxWidth);
  };
});

afterAll(() => {
  canvasPrototype.fillText = fillText;
});

afterEach(async () => {
  act(() => closeAnnotator());
  // The closed editor gives back its text box's history entry a moment later.
  await waitFor(() => expect(window.history.state?.ksAnnotatorTextBox).toBeUndefined());
  cleanup();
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
