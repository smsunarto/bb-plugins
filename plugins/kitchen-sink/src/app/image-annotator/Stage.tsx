import { Konva } from "konva/lib/Core";
import type { Group } from "konva/lib/Group";
import type { Layer } from "konva/lib/Layer";
import { Rect } from "konva/lib/shapes/Rect";
import { Transformer } from "konva/lib/shapes/Transformer";
import type { Stage as KonvaStage } from "konva/lib/Stage";
import {
  memo,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";
import { Button } from "@bb-plugins/ui/button";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Icon } from "@bb-plugins/ui/icon";
import { finishGesture, type Gesture, type StageIntent, type Tool } from "./gesture.ts";
import { drawMark, type MarkOptions } from "./marks.ts";
import {
  COLOR_HEX,
  layered,
  metrics,
  moveShape,
  pinNumbers,
  rectBetween,
  type ColorId,
  type Point,
  type Shape,
  type Size,
} from "./model.ts";
import { canvasMeasure } from "./raster.ts";

interface StageProps {
  readonly url: string;
  readonly image: Size;
  /** The image's size on screen, in CSS pixels; keep it stable while it is unchanged. */
  readonly fit: Size;
  readonly alt: string;
  readonly shapes: readonly Shape[];
  readonly selectedId: string | null;
  readonly tool: Tool;
  readonly color: ColorId;
  /** Called with every finished gesture; keep it stable, the stage is memoised. */
  readonly onIntent: (intent: StageIntent) => void;
}

/** One drawn mark and what it was last drawn from, so an unchanged mark is not redrawn. */
interface Mark {
  readonly group: Group;
  /** Its grab area, in the layer's bottom group. */
  readonly grab: Group;
  readonly shape: Shape;
  readonly number: number;
  readonly options: MarkOptions;
}

/**
 * The Konva stage: one layer in image pixels holding every grab area, above them every mark, and
 * the rectangle being drawn on top. A press takes the mark of the node it hits; each mark and grab
 * area is a group whose id is its shape's.
 */
interface Scene {
  readonly stage: KonvaStage;
  readonly layer: Layer;
  readonly grabs: Group;
  readonly drawn: Group;
  /** The handles that resize the selected rectangle. */
  readonly handles: Transformer;
  readonly preview: Rect;
  readonly marks: Map<string, Mark>;
  /** The selection outline's colour, read from the theme once. */
  readonly outline: string;
  /** Stops a resize in progress and puts the rectangle back, as a second finger does. */
  readonly cancelResize: () => void;
}

/** A finger's minimum target, in CSS pixels (Apple's 44pt). */
const TOUCH_TARGET = 44;
/** A resize handle's drawn size and, with a mouse, how far around it a press takes it, in CSS pixels. */
const HANDLE = { size: 10, reach: 12 };

const sameOptions = (a: MarkOptions, b: MarkOptions) =>
  a.outline === b.outline && a.touchTarget === b.touchTarget;

/**
 * The stage in `container`. `onResize` is called once per resize, when the handle is let go,
 * with the rectangle's new box in image pixels.
 */
function createScene(
  container: HTMLDivElement,
  onResize: (id: string, box: Point & Size) => void,
): Scene {
  const stage = new Konva.Stage({ container, width: 0, height: 0 });
  const layer = new Konva.Layer();
  const grabs = new Konva.Group();
  const drawn = new Konva.Group();
  const theme = getComputedStyle(container);
  const outline = theme.getPropertyValue("--primary").trim();
  const handles = new Transformer({
    rotateEnabled: false,
    flipEnabled: false,
    keepRatio: false,
    ignoreStroke: true,
    // The handles frame the selected rectangle themselves (see the sync below), so the box they
    // scale is the rectangle's own and its far corner stays put.
    borderStroke: outline,
    anchorSize: HANDLE.size,
    anchorCornerRadius: 2,
    anchorStroke: outline,
    anchorFill: theme.getPropertyValue("--background").trim(),
    // Never smaller than a handle, so the rectangle stays visible and grabbable.
    boundBoxFunc: (before, after) =>
      after.width < HANDLE.size * 2 || after.height < HANDLE.size * 2 ? before : after,
  });
  const preview = new Rect({ visible: false, listening: false });
  layer.add(grabs, drawn, handles, preview);
  stage.add(layer);
  // A mark under a mouse shows it can be moved; the surface's class sets every other cursor.
  layer.on("mouseover", () => (container.style.cursor = "move"));
  layer.on("mouseout", () => (container.style.cursor = ""));
  const marks = new Map<string, Mark>();
  let cancelling = false;
  handles.on("transformend", () => {
    const id = handles.nodes()[0]?.id();
    const mark = id === undefined ? undefined : marks.get(id);
    if (!mark || mark.shape.kind !== "rect") return;
    const { group, shape } = mark;
    const box = {
      x: group.x(),
      y: group.y(),
      width: shape.width * group.scaleX(),
      height: shape.height * group.scaleY(),
    };
    // Back to the document's box until it applies, which redraws the mark at scale 1.
    group.scale({ x: 1, y: 1 });
    group.position({ x: shape.x, y: shape.y });
    if (!cancelling) onResize(shape.id, box);
  });
  const cancelResize = () => {
    cancelling = true;
    handles.stopTransform();
    cancelling = false;
    layer.batchDraw();
  };
  return { stage, layer, grabs, drawn, handles, preview, marks, outline, cancelResize };
}

/** How far the image is zoomed, and where its top-left corner sits, in the stage's CSS pixels. */
interface View {
  readonly zoom: number;
  readonly x: number;
  readonly y: number;
}

const FIT_VIEW: View = { zoom: 1, x: 0, y: 0 };
/** The closest zoom: four times the size that fits. */
const MAX_ZOOM = 4;
/** One zoom step from the keyboard or the zoom buttons. */
const ZOOM_STEP = 1.5;
/** An arrow key's step, in CSS pixels; with Shift, ten times that. */
const NUDGE = 1;

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** `view` kept on the image: no zoom past `MAX_ZOOM` or under the fit, and no gap at an edge. */
function clampView(view: View, fit: Size): View {
  const zoom = clamp(view.zoom, 1, MAX_ZOOM);
  const x = clamp(view.x, fit.width * (1 - zoom), 0);
  const y = clamp(view.y, fit.height * (1 - zoom), 0);
  return x === view.x && y === view.y && zoom === view.zoom ? view : { zoom, x, y };
}

/** `view` zoomed to `zoom`, keeping the point at `at` (stage CSS pixels) where it is. */
function zoomAt(view: View, zoom: number, at: Point, fit: Size): View {
  const next = clamp(zoom, 1, MAX_ZOOM);
  const ratio = next / view.zoom;
  return clampView(
    { zoom: next, x: at.x - (at.x - view.x) * ratio, y: at.y - (at.y - view.y) * ratio },
    fit,
  );
}

const ARROWS: Readonly<Record<string, Point>> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

const imageTransform = (view: View) =>
  view.zoom === 1 && view.x === 0 && view.y === 0
    ? ""
    : `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;

/**
 * The view while two fingers pinch: zoomed by how far they spread, and moved so the image point
 * under their starting midpoint stays under their midpoint.
 */
function pinchView(start: readonly Point[], now: readonly Point[], view: View, fit: Size): View {
  const [a0, b0] = start as [Point, Point];
  const [a, b] = now as [Point, Point];
  const spread = Math.hypot(b.x - a.x, b.y - a.y) / (Math.hypot(b0.x - a0.x, b0.y - a0.y) || 1);
  const zoom = clamp(view.zoom * spread, 1, MAX_ZOOM);
  const ratio = zoom / view.zoom;
  const mid0 = { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 };
  const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
  return clampView(
    { zoom, x: mid.x - (mid0.x - view.x) * ratio, y: mid.y - (mid0.y - view.y) * ratio },
    fit,
  );
}

/** What the canvas needs to know to turn a key into a change. */
interface KeyContext {
  readonly tool: Tool;
  readonly view: View;
  readonly fit: Size;
  readonly image: Size;
  readonly selected: Shape | undefined;
  readonly minDrag: number;
}

/** A key on the focused canvas: a new view, an intent for the editor, or null if it does nothing. */
export function stageKey(
  key: string,
  { shift, alt }: { shift: boolean; alt: boolean },
  context: KeyContext,
): { view: View } | { intent: StageIntent } | null {
  const { view, fit } = context;
  const centre = { x: fit.width / 2, y: fit.height / 2 };
  if (key === "+" || key === "=") return { view: zoomAt(view, view.zoom * ZOOM_STEP, centre, fit) };
  if (key === "-" || key === "_") return { view: zoomAt(view, view.zoom / ZOOM_STEP, centre, fit) };
  if (key === "0") return { view: FIT_VIEW };
  if (key === "Enter" || key === " ") return placeAtCentre(context);
  const arrow = ARROWS[key];
  return arrow ? nudge(arrow, shift ? NUDGE * 10 : NUDGE, alt, context) : null;
}

/** A mark with the current tool in the middle of what the view shows. */
function placeAtCentre({ tool, view, fit, image }: KeyContext): { intent: StageIntent } | null {
  if (tool === "select") return null;
  const scale = {
    x: (fit.width / image.width) * view.zoom,
    y: (fit.height / image.height) * view.zoom,
  };
  const at = { x: (fit.width / 2 - view.x) / scale.x, y: (fit.height / 2 - view.y) / scale.y };
  if (tool === "pin" || tool === "text") return { intent: { type: "place", kind: tool, at } };
  // A rectangle a fifth of the view across, to move and resize with the arrow keys.
  const half = { x: image.width / view.zoom / 10, y: image.height / view.zoom / 10 };
  return {
    intent: {
      type: "rect",
      from: { x: at.x - half.x, y: at.y - half.y },
      to: { x: at.x + half.x, y: at.y + half.y },
    },
  };
}

/**
 * The selected mark moved `step` CSS pixels toward `arrow`, or with `resize` a rectangle grown or
 * shrunk from its far corner; held keys make one undo step. With nothing selected and the image
 * zoomed in, the view pans instead.
 */
function nudge(
  arrow: Point,
  step: number,
  resize: boolean,
  { view, fit, image, selected, minDrag }: KeyContext,
): { view: View } | { intent: StageIntent } | null {
  if (!selected) {
    if (view.zoom === 1) return null;
    return {
      view: clampView({ ...view, x: view.x - arrow.x * 40, y: view.y - arrow.y * 40 }, fit),
    };
  }
  const by = {
    x: (arrow.x * step * image.width) / (fit.width * view.zoom),
    y: (arrow.y * step * image.height) / (fit.height * view.zoom),
  };
  if (!resize)
    return { intent: { type: "move", id: selected.id, by, merge: `move:${selected.id}` } };
  if (selected.kind !== "rect") return null;
  const box = {
    x: selected.x,
    y: selected.y,
    width: Math.max(minDrag, selected.width + by.x),
    height: Math.max(minDrag, selected.height + by.y),
  };
  return { intent: { type: "resize", id: selected.id, box, merge: `resize:${selected.id}` } };
}

/** The Konva scene in `host`, made once; a finished resize reaches the latest `onIntent`. */
function useScene(
  host: RefObject<HTMLDivElement | null>,
  onIntent: (intent: StageIntent) => void,
): RefObject<Scene | null> {
  const scene = useRef<Scene | null>(null);
  const intent = useRef(onIntent);
  useLayoutEffect(() => {
    intent.current = onIntent;
  });
  useEffect(() => {
    if (!host.current) return;
    const created = createScene(host.current, (id, box) =>
      intent.current({ type: "resize", id, box }),
    );
    scene.current = created;
    return () => {
      scene.current = null;
      created.stage.destroy();
    };
  }, [host]);
  return scene;
}

/**
 * Calls `onWheel` for wheel events on `element`, which may keep the page still: React's own wheel
 * listener is passive and could not.
 */
function useWheel(element: RefObject<HTMLElement | null>, onWheel: (event: WheelEvent) => void) {
  const latest = useRef(onWheel);
  useLayoutEffect(() => {
    latest.current = onWheel;
  });
  useEffect(() => {
    const target = element.current;
    if (!target) return;
    const listener = (event: WheelEvent) => latest.current(event);
    target.addEventListener("wheel", listener, { passive: false });
    return () => target.removeEventListener("wheel", listener);
  }, [element]);
}

/** What the pointers on the image are doing: a mark gesture, a pan, or a two-finger pinch. */
type Active =
  | { readonly kind: "gesture"; readonly pointerId: number; value: Gesture }
  | { readonly kind: "pan"; readonly pointerId: number; readonly start: Point; readonly view: View }
  | {
      readonly kind: "pinch";
      readonly start: ReadonlyMap<number, Point>;
      readonly view: View;
    };

/**
 * The image with its annotations: an `<img>` under a Konva canvas whose layer is scaled from the
 * image's natural size to `fit`, times the zoom. Mouse, pen and touch share the Pointer Events
 * path; the surface sets `touch-action: none` so a finger draws instead of scrolling. One finger
 * draws, moves or (zoomed in, under Select) pans; a second finger turns the gesture into a pinch
 * that zooms and pans, and the first finger's gesture is dropped. A drag moves Konva nodes
 * directly and reports one intent when it ends, so the document changes once per gesture.
 *
 * The surface is focusable: Enter adds a mark with the current tool in the middle of the view,
 * arrow keys move the selected mark (Alt resizes a rectangle), and + / − / 0 zoom.
 */
export default memo(function Stage({
  url,
  image,
  fit,
  alt,
  shapes,
  selectedId,
  tool,
  color,
  onIntent,
}: StageProps) {
  const surface = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const picture = useRef<HTMLImageElement>(null);
  const active = useRef<Active | null>(null);
  /** Touch points down on the image, in stage CSS pixels. */
  const touches = useRef(new Map<number, Point>());
  const m = metrics(image);
  const hintId = useId();

  const [chosen, setView] = useState<View>(FIT_VIEW);
  const view = clampView(chosen, fit);
  /** The view as drawn now: ahead of `view` while a pinch or pan is in flight. */
  const drawnView = useRef(view);
  useLayoutEffect(() => {
    if (active.current?.kind !== "pinch" && active.current?.kind !== "pan")
      drawnView.current = view;
  });
  const scaleX = (fit.width / image.width) * view.zoom;
  const scaleY = (fit.height / image.height) * view.zoom;

  const scene = useScene(host, onIntent);

  const coarse = usePointerCoarse();
  /**
   * A finger's target in image pixels, so a scaled-down image's marks stay grabbable on a touch
   * screen. Only under Select: with a drawing tool a press places a mark, however close to another.
   */
  const touchTarget = coarse && tool === "select" ? TOUCH_TARGET / scaleX : 0;
  const numbers = useMemo(() => pinNumbers(shapes), [shapes]);
  // Pins above text above rectangles, so a press on a pin's badge never lands on an edge band.
  const ordered = useMemo(() => layered(shapes), [shapes]);

  /** Shows `next` at once, without a render: the layer and the image follow the fingers. */
  const showView = (next: View) => {
    drawnView.current = next;
    const current = scene.current;
    if (current) {
      current.layer.position({ x: next.x, y: next.y });
      current.layer.scale({
        x: (fit.width / image.width) * next.zoom,
        y: (fit.height / image.height) * next.zoom,
      });
      current.layer.batchDraw();
    }
    if (picture.current) picture.current.style.transform = imageTransform(next);
  };

  // Bring the canvas in line with the document: redraw only marks whose shape, number or
  // selection changed, keep their order, and drop deleted ones.
  useEffect(() => {
    const current = scene.current;
    if (!current) return;
    const { stage, layer, grabs, drawn, handles, marks } = current;
    stage.size(fit);
    layer.position({ x: view.x, y: view.y });
    layer.scale({ x: scaleX, y: scaleY });
    const seen = new Set<string>();
    for (const shape of ordered) {
      seen.add(shape.id);
      const number = numbers.get(shape.id) ?? 0;
      const options = {
        outline: shape.id === selectedId && shape.kind !== "rect" ? current.outline : null,
        touchTarget,
      };
      const mark = marks.get(shape.id);
      const group = mark?.group ?? new Konva.Group({ id: shape.id });
      const grab = mark?.grab ?? new Konva.Group({ id: shape.id });
      if (!mark) {
        drawn.add(group);
        grabs.add(grab);
      }
      if (
        !mark ||
        mark.shape !== shape ||
        mark.number !== number ||
        !sameOptions(mark.options, options)
      ) {
        drawMark(group, grab, shape, number, image, options);
        marks.set(shape.id, { group, grab, shape, number, options });
      }
      group.moveToTop();
      grab.moveToTop();
    }
    for (const [id, mark] of marks) {
      if (seen.has(id)) continue;
      mark.group.destroy();
      mark.grab.destroy();
      marks.delete(id);
    }
    const selected = selectedId === null ? undefined : marks.get(selectedId);
    handles.nodes(selected?.shape.kind === "rect" ? [selected.group] : []);
    // The dashed frame a selected mark gets, in CSS pixels: the handles stay a constant size.
    handles.setAttrs({
      padding: m.stroke * 2 * scaleX,
      borderStrokeWidth: Math.max(1, m.stroke / 2) * scaleX,
      borderDash: [m.stroke * 2 * scaleX, m.stroke * scaleX],
    });
    // Under Select, a finger gets a 44px target around each handle, as it does around each mark.
    handles.anchorStyleFunc((anchor) =>
      anchor.hitStrokeWidth(touchTarget > 0 ? TOUCH_TARGET - HANDLE.size : HANDLE.reach),
    );
    // Drawn now, not next frame: the next press hit-tests against this layer.
    layer.draw();
  }, [
    scene,
    ordered,
    numbers,
    selectedId,
    touchTarget,
    fit,
    image,
    m.stroke,
    view,
    scaleX,
    scaleY,
  ]);

  /** A point on the surface in stage CSS pixels, from the client position. */
  const onStage = (clientX: number, clientY: number): Point => {
    const bounds = surface.current?.getBoundingClientRect();
    if (!bounds?.width || !bounds.height) return { x: 0, y: 0 };
    return {
      x: ((clientX - bounds.left) / bounds.width) * fit.width,
      y: ((clientY - bounds.top) / bounds.height) * fit.height,
    };
  };
  /** A stage point in image pixels, through the view drawn now. */
  const toImage = (point: Point, shown = drawnView.current): Point => ({
    x: ((point.x - shown.x) / (fit.width * shown.zoom)) * image.width,
    y: ((point.y - shown.y) / (fit.height * shown.zoom)) * image.height,
  });

  /** Drops the gesture in progress, as a cancelled pointer does: nothing is drawn or moved. */
  const dropGesture = (element: HTMLElement) => {
    const current = active.current;
    active.current = null;
    if (!current || current.kind !== "gesture") return;
    if (element.hasPointerCapture(current.pointerId))
      element.releasePointerCapture(current.pointerId);
    const drawn = scene.current;
    if (!drawn) return;
    drawn.preview.visible(false);
    if (current.value.kind === "move") placeMoved(current.value, { x: 0, y: 0 });
    drawn.layer.batchDraw();
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = scene.current;
    if (event.button !== 0 || !current) return;
    const point = onStage(event.clientX, event.clientY);
    if (event.pointerType === "touch") {
      touches.current.set(event.pointerId, point);
      if (touches.current.size === 2) {
        // A second finger: whatever the first began becomes a pinch.
        dropGesture(event.currentTarget);
        current.cancelResize();
        for (const id of touches.current.keys()) event.currentTarget.setPointerCapture(id);
        active.current = {
          kind: "pinch",
          start: new Map(touches.current),
          view: drawnView.current,
        };
        return;
      }
      if (touches.current.size > 2) return;
    }
    if (active.current) return;
    const start = toImage(point);
    const target = current.stage.getIntersection(point)?.getParent();
    // A press on a resize handle is the handles' own until it lifts.
    if (target === current.handles) return;
    const hit = target?.id() || null;
    let next: Active | null = null;
    if (hit !== null) {
      onIntent({ type: "select", id: hit });
      next = {
        kind: "gesture",
        pointerId: event.pointerId,
        value: { kind: "move", id: hit, start, by: { x: 0, y: 0 }, reopen: hit === selectedId },
      };
    } else if (tool === "select") {
      onIntent({ type: "select", id: null });
      // Zoomed in, a drag on the image under Select pans it.
      if (drawnView.current.zoom > 1)
        next = { kind: "pan", pointerId: event.pointerId, start: point, view: drawnView.current };
    } else {
      next = {
        kind: "gesture",
        pointerId: event.pointerId,
        value: { kind: tool === "rect" ? "draw" : "tap", start, current: start },
      };
    }
    if (!next) return;
    if (event.pointerType !== "mouse") {
      // A tap's compatibility mouse events would collapse the selection in the text box a new
      // mark opens, so typing appended to "Text". Move focus to the surface as a mouse press does,
      // so the editor's shortcuts keep working on a tablet with a keyboard.
      event.preventDefault();
      event.currentTarget.focus();
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = next;
  };

  /** The moved mark's group placed where `gesture` has dragged it, kept inside the image. */
  const placeMoved = (gesture: Extract<Gesture, { kind: "move" }>, by: Point) => {
    const mark = scene.current?.marks.get(gesture.id);
    if (!mark) return;
    const { x, y } = moveShape(mark.shape, by, image, canvasMeasure);
    mark.group.position({ x, y });
    mark.grab.position({ x, y });
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = active.current;
    const drawn = scene.current;
    if (!current || !drawn) return;
    const point = onStage(event.clientX, event.clientY);
    if (event.pointerType === "touch" && touches.current.has(event.pointerId))
      touches.current.set(event.pointerId, point);
    if (current.kind === "pinch") {
      if (touches.current.size === 2)
        showView(
          pinchView([...current.start.values()], [...touches.current.values()], current.view, fit),
        );
      return;
    }
    if (event.pointerId !== current.pointerId) return;
    if (current.kind === "pan") {
      showView(
        clampView(
          {
            ...current.view,
            x: current.view.x + point.x - current.start.x,
            y: current.view.y + point.y - current.start.y,
          },
          fit,
        ),
      );
      return;
    }
    const at = toImage(point);
    const { value } = current;
    if (value.kind === "move") {
      const by = { x: at.x - value.start.x, y: at.y - value.start.y };
      current.value = { ...value, by };
      placeMoved(value, by);
    } else {
      current.value = { ...value, current: at };
      // A tap draws nothing while it lasts.
      if (value.kind === "tap") return;
      drawn.preview.setAttrs({
        ...rectBetween(value.start, at, image),
        visible: true,
        stroke: COLOR_HEX[color],
        strokeWidth: m.stroke,
        dash: [m.stroke * 2, m.stroke * 2],
      });
    }
    // However fast the pointer reports, Konva redraws once per frame.
    drawn.layer.batchDraw();
  };

  const end = (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
    touches.current.delete(event.pointerId);
    const current = active.current;
    if (!current) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (current.kind === "pinch" || current.kind === "pan") {
      if (current.kind === "pan" && event.pointerId !== current.pointerId) return;
      // A pinch ends with its first lifted finger; the other then does nothing until it lifts.
      active.current = null;
      setView(drawnView.current);
      return;
    }
    if (event.pointerId !== current.pointerId) return;
    active.current = null;
    const finished = cancelled ? null : finishGesture(current.value, tool, m.minDrag);
    const drawn = scene.current;
    if (drawn) {
      drawn.preview.visible(false);
      // A move that applies redraws from the document; any other puts the mark back.
      if (current.value.kind === "move" && finished?.type !== "move")
        placeMoved(current.value, { x: 0, y: 0 });
      drawn.layer.batchDraw();
    }
    if (finished) onIntent(finished);
  };

  // A wheel with Ctrl or ⌘ (a trackpad pinch) zooms at the pointer; zoomed in, a plain wheel pans.
  useWheel(surface, (event) => {
    const shown = drawnView.current;
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      const at = onStage(event.clientX, event.clientY);
      setView(zoomAt(shown, shown.zoom * Math.exp(-event.deltaY / 200), at, fit));
    } else if (shown.zoom > 1) {
      event.preventDefault();
      setView(clampView({ ...shown, x: shown.x - event.deltaX, y: shown.y - event.deltaY }, fit));
    }
  });

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey) return;
    const change = stageKey(
      event.key,
      { shift: event.shiftKey, alt: event.altKey },
      {
        tool,
        view,
        fit,
        image,
        selected: shapes.find((shape) => shape.id === selectedId),
        minDrag: m.minDrag,
      },
    );
    if (!change) return;
    event.preventDefault();
    if ("view" in change) setView(change.view);
    else onIntent(change.intent);
  };

  return (
    <div className="relative size-full">
      {/* oxlint-disable jsx-a11y/no-noninteractive-tabindex, jsx-a11y/no-noninteractive-element-interactions -- the canvas is an ARIA application: focusable, with its own keys, described below. */}
      <div
        ref={surface}
        role="application"
        aria-roledescription="annotation canvas"
        aria-label={alt}
        aria-describedby={hintId}
        tabIndex={0}
        data-annotation-surface
        data-tool={tool}
        className="relative size-full touch-none overflow-hidden select-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring data-[tool=pin]:cursor-cell data-[tool=rect]:cursor-crosshair data-[tool=text]:cursor-text"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={(event) => end(event, false)}
        onPointerCancel={(event) => end(event, true)}
        onKeyDown={onKeyDown}
      >
        <img
          ref={picture}
          src={url}
          alt=""
          draggable={false}
          className="block size-full origin-top-left select-none"
          style={{ transform: imageTransform(view) }}
        />
        <div ref={host} aria-hidden className="absolute inset-0" />
        <span id={hintId} className="sr-only">
          Enter adds a mark with the current tool. Arrow keys move the selected mark, Shift moves it
          further, and Alt with the arrow keys resizes a rectangle. Plus and minus zoom; 0 fits the
          image.
        </span>
      </div>
      {/* oxlint-enable jsx-a11y/no-noninteractive-tabindex, jsx-a11y/no-noninteractive-element-interactions */}
      {view.zoom > 1 ? (
        <Button
          variant="secondary"
          size="sm"
          className="absolute right-2 bottom-2 pointer-coarse:h-11"
          aria-label={`Zoom ${Math.round(view.zoom * 100)}%: fit the image`}
          onClick={() => setView(FIT_VIEW)}
        >
          <Icon name="Minimize2" aria-hidden />
          {Math.round(view.zoom * 100)}%
        </Button>
      ) : null}
    </div>
  );
});
