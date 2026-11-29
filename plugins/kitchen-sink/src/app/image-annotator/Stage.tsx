import {
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { usePointerCoarse } from "../components/ui/hooks/use-pointer-coarse.ts";
import {
  COLOR_HEX,
  FONT_FAMILY,
  HALO,
  haloWidth,
  labelInk,
  layered,
  metrics,
  moveShape,
  pinNumbers,
  PIN_RING,
  rectBetween,
  TEXT_ASCENT,
  TEXT_LINE_HEIGHT,
  textFont,
  textLayoutOf,
  type ColorId,
  type Point,
  type Shape,
  type Size,
} from "./model.ts";
import { canvasMeasure, pinGeometry } from "./render-png.ts";

export type Tool = "select" | "rect" | "text" | "pin";

/** What a finished gesture asks the editor to do; the stage keeps no document state. */
export type StageIntent =
  | { readonly type: "select"; readonly id: string | null }
  | { readonly type: "move"; readonly id: string; readonly by: Point }
  | { readonly type: "rect"; readonly from: Point; readonly to: Point }
  | { readonly type: "place"; readonly kind: "text" | "pin"; readonly at: Point };

/** The shape a drawing intent creates, in `color`, or null for an intent that creates none. */
export function shapeFor(
  intent: StageIntent,
  color: ColorId,
  image: Size,
  id: string,
): Shape | null {
  if (intent.type === "rect")
    return { id, kind: "rect", color, ...rectBetween(intent.from, intent.to, image) };
  if (intent.type !== "place") return null;
  const { x, y } = intent.at;
  return intent.kind === "text"
    ? { id, kind: "text", color, x, y, text: "Text" }
    : { id, kind: "pin", color, x, y, comment: "" };
}

type Gesture =
  | { readonly kind: "draw"; readonly start: Point; readonly current: Point }
  | { readonly kind: "move"; readonly id: string; readonly start: Point; readonly by: Point }
  | { readonly kind: "tap"; readonly start: Point; readonly current: Point };

/** The user's gesture as the editor applies it: drag past the threshold to draw or move. */
export function finishGesture(gesture: Gesture, tool: Tool, minDrag: number): StageIntent | null {
  const dx = gesture.kind === "move" ? gesture.by.x : gesture.current.x - gesture.start.x;
  const dy = gesture.kind === "move" ? gesture.by.y : gesture.current.y - gesture.start.y;
  const dragged = Math.hypot(dx, dy) >= minDrag;
  switch (gesture.kind) {
    case "move":
      return dragged ? { type: "move", id: gesture.id, by: gesture.by } : null;
    case "draw":
      return dragged ? { type: "rect", from: gesture.start, to: gesture.current } : null;
    case "tap":
      if (dragged || (tool !== "text" && tool !== "pin")) return null;
      return { type: "place", kind: tool, at: gesture.start };
  }
}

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

interface Active {
  readonly pointerId: number;
  value: Gesture;
  frame: number | null;
}

/** A finger's minimum target, in CSS pixels (Apple's 44pt). */
const TOUCH_TARGET = 44;

/**
 * The image with its annotations: an `<img>` and an SVG whose viewBox is the
 * image's natural size, fit to the space available. Mouse, pen and touch
 * share the Pointer Events path; the surface sets `touch-action: none` so a
 * finger draws instead of scrolling. One pointer at a time: a second finger
 * or a resting palm is ignored until the first lifts.
 */
export const Stage = memo(function Stage({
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
  const [fit, setFit] = useState<Size | null>(null);
  const active = useRef<Active | null>(null);
  /** The drag being drawn: a rectangle preview or a moved shape, rendered once per frame. */
  const [draft, setDraft] = useState<Gesture | null>(null);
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

  useEffect(
    () => () => {
      const pending = active.current?.frame;
      if (pending != null) cancelAnimationFrame(pending);
    },
    [],
  );

  // Read where the image is now on every event, not once per gesture: if the layout moves
  // mid-drag, the mark still follows the pointer.
  const toImage = (event: ReactPointerEvent<SVGSVGElement>): Point => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return {
      x: ((event.clientX - bounds.left) / bounds.width) * image.width,
      y: ((event.clientY - bounds.top) / bounds.height) * image.height,
    };
  };

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0 || active.current) return;
    const start = toImage(event);
    const hit =
      (event.target as Element).closest("[data-shape-id]")?.getAttribute("data-shape-id") ?? null;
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
      // A tap's compatibility mouse events would collapse the selection in the field a new mark
      // focuses, so typing appended to "Text". Move focus to the editor as a mouse press does:
      // that closes a phone keyboard and keeps the editor's shortcuts working.
      event.preventDefault();
      event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus();
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    active.current = { pointerId: event.pointerId, value: next, frame: null };
  };

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const current = active.current;
    if (!current || event.pointerId !== current.pointerId) return;
    const point = toImage(event);
    const { value } = current;
    current.value =
      value.kind === "move"
        ? { ...value, by: { x: point.x - value.start.x, y: point.y - value.start.y } }
        : { ...value, current: point };
    // A tap draws nothing while it lasts; a drag redraws once per frame, however fast the pointer reports.
    if (current.value.kind === "tap" || current.frame !== null) return;
    current.frame = requestAnimationFrame(() => {
      current.frame = null;
      if (active.current === current) setDraft(current.value);
    });
  };

  const end = (event: ReactPointerEvent<SVGSVGElement>, cancelled: boolean) => {
    const current = active.current;
    if (!current || event.pointerId !== current.pointerId) return;
    active.current = null;
    if (current.frame !== null) cancelAnimationFrame(current.frame);
    setDraft(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (cancelled) return;
    const intent = finishGesture(current.value, tool, m.minDrag);
    if (intent) onIntent(intent);
  };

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
  const movedId = draft?.kind === "move" ? draft.id : null;
  const moved = useMemo(() => {
    if (draft?.kind !== "move") return null;
    const shape = shapes.find((candidate) => candidate.id === draft.id);
    return shape ? moveShape(shape, draft.by, image, canvasMeasure) : null;
  }, [draft, shapes, image]);
  const preview = draft?.kind === "draw" ? rectBetween(draft.start, draft.current, image) : null;

  return (
    <div ref={frame} className="flex size-full min-h-0 min-w-0 items-center justify-center">
      {fit === null ? null : (
        <div className="relative shrink-0" style={{ width: fit.width, height: fit.height }}>
          <img
            src={url}
            alt={alt}
            draggable={false}
            className="block size-full select-none rounded-sm"
          />
          <svg
            aria-label="Annotations"
            viewBox={`0 0 ${image.width} ${image.height}`}
            preserveAspectRatio="none"
            data-tool={tool}
            className="absolute inset-0 size-full touch-none select-none data-[tool=rect]:cursor-crosshair data-[tool=pin]:cursor-cell data-[tool=text]:cursor-text"
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={(event) => end(event, false)}
            onPointerCancel={(event) => end(event, true)}
          >
            {/* Grab areas first, under every visible mark: a press on a pin's badge or a mark's
                outline always takes that mark, whatever wider grab area overlaps it. */}
            {ordered.map((shape) => (
              <GrabArea
                key={shape.id}
                shape={shape.id === movedId && moved ? moved : shape}
                image={image}
                touchTarget={touchTarget}
              />
            ))}
            {ordered.map((shape) => (
              <ShapeMark
                key={shape.id}
                shape={shape.id === movedId && moved ? moved : shape}
                number={numbers.get(shape.id) ?? 0}
                image={image}
                selected={shape.id === selectedId}
              />
            ))}
            {preview ? (
              <rect
                {...preview}
                fill="none"
                stroke={COLOR_HEX[color]}
                strokeWidth={m.stroke}
                strokeDasharray={`${m.stroke * 2} ${m.stroke * 2}`}
              />
            ) : null}
          </svg>
        </div>
      )}
    </div>
  );
});

const halo = { stroke: HALO.color, strokeOpacity: HALO.opacity, fill: "none" } as const;

/**
 * The invisible area around a mark that a press grabs it by: a rectangle's edge band and a
 * pin's ring. A band leaves the rectangle's middle free, so a press there can draw a new one.
 */
const GrabArea = memo(function GrabArea({
  shape,
  image,
  touchTarget,
}: {
  shape: Shape;
  image: Size;
  /** The least width of a grab area, in image pixels; 0 unless a finger is selecting. */
  touchTarget: number;
}) {
  const m = metrics(image);
  if (shape.kind === "rect")
    return (
      <rect
        data-shape-id={shape.id}
        x={shape.x}
        y={shape.y}
        width={shape.width}
        height={shape.height}
        fill="none"
        stroke="transparent"
        strokeWidth={Math.max(m.stroke * 6, 16, touchTarget)}
        pointerEvents="stroke"
        className="cursor-move"
      />
    );
  if (shape.kind === "pin")
    return (
      <circle
        data-shape-id={shape.id}
        cx={shape.x}
        cy={shape.y}
        r={Math.max(m.pinRadius * 1.6, touchTarget / 2)}
        fill="transparent"
        className="cursor-move"
      />
    );
  return null;
});

/** One mark; memoised, so dragging or typing redraws only the shape that changed. */
const ShapeMark = memo(function ShapeMark({
  shape,
  number,
  image,
  selected,
}: {
  shape: Shape;
  number: number;
  image: Size;
  selected: boolean;
}) {
  const m = metrics(image);
  const color = COLOR_HEX[shape.color];
  const outline = {
    fill: "none",
    stroke: "var(--primary)",
    strokeWidth: Math.max(1, m.stroke / 2),
    strokeDasharray: `${m.stroke * 2} ${m.stroke}`,
  };
  if (shape.kind === "rect") {
    const box = { x: shape.x, y: shape.y, width: shape.width, height: shape.height };
    return (
      <g data-shape-id={shape.id} className="cursor-move">
        <rect {...box} {...halo} strokeWidth={m.stroke + 2 * Math.max(1, m.stroke / 2)} />
        <rect {...box} fill="none" stroke={color} strokeWidth={m.stroke} />
        {selected ? (
          <rect
            x={shape.x - m.stroke * 2}
            y={shape.y - m.stroke * 2}
            width={shape.width + m.stroke * 4}
            height={shape.height + m.stroke * 4}
            {...outline}
          />
        ) : null}
      </g>
    );
  }
  if (shape.kind === "text") {
    const layout = textLayoutOf(shape, image, canvasMeasure);
    const lineHeight = m.fontSize * TEXT_LINE_HEIGHT;
    // One <text> per line at an explicit baseline: WebKit drops a <tspan>'s dominant-baseline.
    const lines = layout.lines.map((line, index) => ({
      line,
      y: shape.y + index * lineHeight + m.fontSize * TEXT_ASCENT,
    }));
    const text = { style: { font: textFont(m.fontSize), whiteSpace: "pre" as const } };
    return (
      <g data-shape-id={shape.id} className="cursor-move">
        <rect
          x={shape.x - 4}
          y={shape.y - 4}
          width={layout.width + 8}
          height={layout.height + 8}
          fill="transparent"
        />
        {lines.map(({ line, y }) => (
          <text
            key={y}
            x={shape.x}
            y={y}
            {...text}
            fill={color}
            stroke={HALO.color}
            strokeOpacity={HALO.opacity}
            strokeWidth={haloWidth(m.fontSize)}
            paintOrder="stroke"
          >
            {line}
          </text>
        ))}
        {selected ? (
          <rect
            x={shape.x - 6}
            y={shape.y - 6}
            width={layout.width + 12}
            height={layout.height + 12}
            {...outline}
          />
        ) : null}
      </g>
    );
  }
  const pin = pinGeometry(m.pinRadius);
  return (
    <g data-shape-id={shape.id} className="cursor-move">
      <circle
        cx={shape.x}
        cy={shape.y}
        r={m.pinRadius + pin.ring / 2 + pin.halo / 2}
        {...halo}
        strokeWidth={pin.halo}
      />
      <circle
        cx={shape.x}
        cy={shape.y}
        r={m.pinRadius}
        fill={color}
        stroke={PIN_RING}
        strokeWidth={pin.ring}
      />
      <text
        x={shape.x}
        y={shape.y + m.pinRadius * 0.05}
        fill={labelInk(shape.color)}
        fontFamily={FONT_FAMILY}
        fontSize={pin.label}
        fontWeight={700}
        textAnchor="middle"
        dominantBaseline="central"
      >
        {number}
      </text>
      {selected ? (
        <circle cx={shape.x} cy={shape.y} r={m.pinRadius + m.stroke * 2} {...outline} />
      ) : null}
    </g>
  );
});
