import { Konva } from "konva/lib/Core";
import type { Group } from "konva/lib/Group";
import type { Layer } from "konva/lib/Layer";
import { Rect } from "konva/lib/shapes/Rect";
import { Transformer } from "konva/lib/shapes/Transformer";
import type { Stage as KonvaStage } from "konva/lib/Stage";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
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
  // A mark under a mouse shows it can be moved; the frame's class sets every other cursor.
  layer.on("mouseover", () => (container.style.cursor = "move"));
  layer.on("mouseout", () => (container.style.cursor = ""));
  const marks = new Map<string, Mark>();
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
    onResize(shape.id, box);
  });
  return { stage, layer, grabs, drawn, handles, preview, marks, outline };
}

/**
 * The image with its annotations: an `<img>` under a Konva canvas whose layer
 * is scaled from the image's natural size to the space available. Mouse, pen
 * and touch share the Pointer Events path; the surface sets
 * `touch-action: none` so a finger draws instead of scrolling. One pointer at
 * a time: a second finger or a resting palm is ignored until the first lifts.
 * A drag moves Konva nodes directly and reports one intent when it ends, so
 * the document changes once per gesture.
 */
export default memo(function Stage({
  url,
  image,
  alt,
  shapes,
  selectedId,
  tool,
  color,
  onIntent,
}: StageProps) {
  const frame = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const scene = useRef<Scene | null>(null);
  const [fit, setFit] = useState<Size | null>(null);
  const active = useRef<{ readonly pointerId: number; value: Gesture } | null>(null);
  const m = metrics(image);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      const scale = Math.min(width / image.width, height / image.height, 4);
      const next = scale > 0 ? { width: image.width * scale, height: image.height * scale } : null;
      setFit((current) =>
        current?.width === next?.width && current?.height === next?.height ? current : next,
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [image.width, image.height]);

  // The latest `onIntent`, for the resize handler the scene registers once.
  const intent = useRef(onIntent);
  useLayoutEffect(() => {
    intent.current = onIntent;
  });
  const shown = fit !== null;
  useEffect(() => {
    if (!shown || !host.current) return;
    const created = createScene(host.current, (id, box) =>
      intent.current({ type: "resize", id, box }),
    );
    scene.current = created;
    return () => {
      scene.current = null;
      created.stage.destroy();
    };
  }, [shown]);

  const coarse = usePointerCoarse();
  /**
   * A finger's target in image pixels, so a scaled-down image's marks stay grabbable on a touch
   * screen. Only under Select: with a drawing tool a press places a mark, however close to another.
   */
  const touchTarget =
    coarse && fit && tool === "select" ? (TOUCH_TARGET * image.width) / fit.width : 0;
  const numbers = useMemo(() => pinNumbers(shapes), [shapes]);
  // Pins above text above rectangles, so a press on a pin's badge never lands on an edge band.
  const ordered = useMemo(() => layered(shapes), [shapes]);

  // Bring the canvas in line with the document: redraw only marks whose shape, number or
  // selection changed, keep their order, and drop deleted ones.
  useEffect(() => {
    const current = scene.current;
    if (!current || !fit) return;
    const { stage, layer, grabs, drawn, handles, marks } = current;
    stage.size(fit);
    layer.scale({ x: fit.width / image.width, y: fit.height / image.height });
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
    const scale = fit.width / image.width;
    handles.setAttrs({
      padding: m.stroke * 2 * scale,
      borderStrokeWidth: Math.max(1, m.stroke / 2) * scale,
      borderDash: [m.stroke * 2 * scale, m.stroke * scale],
    });
    // Under Select, a finger gets a 44px target around each handle, as it does around each mark.
    handles.anchorStyleFunc((anchor) =>
      anchor.hitStrokeWidth(touchTarget > 0 ? TOUCH_TARGET - HANDLE.size : HANDLE.reach),
    );
    // Drawn now, not next frame: the next press hit-tests against this layer.
    layer.draw();
  }, [ordered, numbers, selectedId, touchTarget, fit, image, m.stroke]);

  // Read where the image is now on every event, not once per gesture: if the layout moves
  // mid-drag, the mark still follows the pointer.
  const locate = (event: ReactPointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const onScreen = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
    const inImage: Point = {
      x: (onScreen.x / bounds.width) * image.width,
      y: (onScreen.y / bounds.height) * image.height,
    };
    return { onScreen, inImage };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const current = scene.current;
    if (event.button !== 0 || active.current || !current) return;
    const { onScreen, inImage: start } = locate(event);
    const target = current.stage.getIntersection(onScreen)?.getParent();
    // A press on a resize handle is the handles' own until it lifts.
    if (target === current.handles) return;
    const hit = target?.id() || null;
    let next: Gesture | null;
    if (hit !== null) {
      onIntent({ type: "select", id: hit });
      next = { kind: "move", id: hit, start, by: { x: 0, y: 0 } };
    } else if (tool === "select") {
      onIntent({ type: "select", id: null });
      next = null;
    } else {
      next = { kind: tool === "rect" ? "draw" : "tap", start, current: start };
    }
    if (!next) return;
    if (event.pointerType !== "mouse") {
      // A tap's compatibility mouse events would collapse the selection in the text box a new
      // mark opens, so typing appended to "Text". Move focus to the editor as a mouse press does,
      // so its shortcuts keep working on a tablet with a keyboard.
      event.preventDefault();
      event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus();
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = { pointerId: event.pointerId, value: next };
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
    if (!current || !drawn || event.pointerId !== current.pointerId) return;
    const point = locate(event).inImage;
    const { value } = current;
    if (value.kind === "move") {
      const by = { x: point.x - value.start.x, y: point.y - value.start.y };
      current.value = { ...value, by };
      placeMoved(value, by);
    } else {
      current.value = { ...value, current: point };
      // A tap draws nothing while it lasts.
      if (value.kind === "tap") return;
      drawn.preview.setAttrs({
        ...rectBetween(value.start, point, image),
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
    const current = active.current;
    if (!current || event.pointerId !== current.pointerId) return;
    active.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    const intent = cancelled ? null : finishGesture(current.value, tool, m.minDrag);
    const drawn = scene.current;
    if (drawn) {
      drawn.preview.visible(false);
      // A move that applies redraws from the document; any other puts the mark back.
      if (current.value.kind === "move" && intent?.type !== "move")
        placeMoved(current.value, { x: 0, y: 0 });
      drawn.layer.batchDraw();
    }
    if (intent) onIntent(intent);
  };

  return (
    <div ref={frame} className="flex size-full min-h-0 min-w-0 items-center justify-center">
      {fit === null ? null : (
        <div
          // The image's alt text names it; the canvas over it is drawn, not read.
          data-annotation-surface
          data-tool={tool}
          className="relative shrink-0 touch-none select-none data-[tool=pin]:cursor-cell data-[tool=rect]:cursor-crosshair data-[tool=text]:cursor-text"
          style={{ width: fit.width, height: fit.height }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={(event) => end(event, false)}
          onPointerCancel={(event) => end(event, true)}
        >
          <img
            src={url}
            alt={alt}
            draggable={false}
            className="block size-full select-none rounded-sm"
          />
          <div ref={host} aria-hidden className="absolute inset-0" />
        </div>
      )}
    </div>
  );
});
