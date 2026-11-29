import { memo, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  COLOR_VARIABLE,
  metrics,
  moveShape,
  pinNumber,
  rectBetween,
  type ColorId,
  type Point,
  type Shape,
  type Size,
} from "./model.ts";
import { FONT_FAMILY, HALO_OPACITY, haloWidth, TEXT_LINE_HEIGHT } from "./render-png.ts";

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

const colorOf = (color: ColorId) => `var(${COLOR_VARIABLE[color]})`;

interface StageProps {
  readonly url: string;
  readonly image: Size;
  readonly alt: string;
  readonly shapes: readonly Shape[];
  readonly selectedId: string | null;
  readonly tool: Tool;
  readonly color: ColorId;
  readonly onIntent: (intent: StageIntent) => void;
}

/**
 * The image with its annotations: an `<img>` and an SVG whose viewBox is the
 * image's natural size, fit to the space available. Mouse, pen and touch
 * share the Pointer Events path; the surface sets `touch-action: none` so a
 * finger draws instead of scrolling.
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
  const gesture = useRef<{ value: Gesture; bounds: DOMRect } | null>(null);
  const [draft, setDraft] = useState<Gesture | null>(null);
  const m = metrics(image);

  useEffect(() => {
    const element = frame.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      const scale = Math.min(width / image.width, height / image.height, 4);
      setFit(scale > 0 ? { width: image.width * scale, height: image.height * scale } : null);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [image.width, image.height]);

  const toImage = (event: ReactPointerEvent, bounds: DOMRect): Point => ({
    x: ((event.clientX - bounds.left) / bounds.width) * image.width,
    y: ((event.clientY - bounds.top) / bounds.height) * image.height,
  });

  const onPointerDown = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (event.button !== 0 || gesture.current) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const start = toImage(event, bounds);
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
    event.currentTarget.setPointerCapture(event.pointerId);
    gesture.current = { value: next, bounds };
    setDraft(next);
  };

  const onPointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    const active = gesture.current;
    if (!active) return;
    const point = toImage(event, active.bounds);
    const { value } = active;
    const next: Gesture =
      value.kind === "move"
        ? { ...value, by: { x: point.x - value.start.x, y: point.y - value.start.y } }
        : { ...value, current: point };
    active.value = next;
    setDraft(next);
  };

  const end = (event: ReactPointerEvent<SVGSVGElement>, cancelled: boolean) => {
    const active = gesture.current;
    if (!active) return;
    gesture.current = null;
    setDraft(null);
    if (event.currentTarget.hasPointerCapture(event.pointerId))
      event.currentTarget.releasePointerCapture(event.pointerId);
    if (cancelled) return;
    const intent = finishGesture(active.value, tool, m.minDrag);
    if (intent) onIntent(intent);
  };

  const shown =
    draft?.kind === "move"
      ? shapes.map((shape) => (shape.id === draft.id ? moveShape(shape, draft.by) : shape))
      : shapes;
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
            {shown.map((shape) => (
              <ShapeMark
                key={shape.id}
                shape={shape}
                shapes={shown}
                image={image}
                selected={shape.id === selectedId}
              />
            ))}
            {preview ? (
              <rect
                {...preview}
                fill="none"
                stroke={colorOf(color)}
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

/** Each line with its offset in the text, a key that stays put while later lines change. */
function lineStarts(lines: readonly string[]): { line: string; start: number }[] {
  let start = 0;
  return lines.map((line) => {
    const entry = { line, start };
    start += line.length + 1;
    return entry;
  });
}

function ShapeMark({
  shape,
  shapes,
  image,
  selected,
}: {
  shape: Shape;
  shapes: readonly Shape[];
  image: Size;
  selected: boolean;
}) {
  const m = metrics(image);
  const color = colorOf(shape.color);
  const outline = {
    fill: "none",
    stroke: "var(--primary)",
    strokeWidth: Math.max(1, m.stroke / 2),
    strokeDasharray: `${m.stroke * 2} ${m.stroke}`,
  };
  if (shape.kind === "rect") {
    return (
      <g data-shape-id={shape.id} className="cursor-move">
        <rect
          x={shape.x}
          y={shape.y}
          width={shape.width}
          height={shape.height}
          fill="none"
          stroke={color}
          strokeWidth={m.stroke}
        />
        {/* A wide invisible edge is the handle, so a press inside the rectangle can still draw a new one. */}
        <rect
          x={shape.x}
          y={shape.y}
          width={shape.width}
          height={shape.height}
          fill="none"
          stroke="transparent"
          strokeWidth={Math.max(m.stroke * 6, 16)}
          pointerEvents="stroke"
        />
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
    const lines = shape.text.split("\n");
    const width = Math.max(...lines.map((line) => line.length), 1) * m.fontSize * 0.6;
    const height = lines.length * m.fontSize * TEXT_LINE_HEIGHT;
    return (
      <g data-shape-id={shape.id} className="cursor-move">
        <rect
          x={shape.x - 4}
          y={shape.y - 4}
          width={width + 8}
          height={height + 8}
          fill="transparent"
        />
        <text
          x={shape.x}
          y={shape.y}
          fill={color}
          stroke="black"
          strokeOpacity={HALO_OPACITY}
          strokeWidth={haloWidth(m.fontSize)}
          paintOrder="stroke"
          fontFamily={FONT_FAMILY}
          fontSize={m.fontSize}
          fontWeight={600}
          dominantBaseline="text-before-edge"
        >
          {lineStarts(lines).map(({ line, start }, index) => (
            <tspan key={start} x={shape.x} y={shape.y + index * m.fontSize * TEXT_LINE_HEIGHT}>
              {line || " "}
            </tspan>
          ))}
        </text>
        {selected ? (
          <rect
            x={shape.x - 6}
            y={shape.y - 6}
            width={width + 12}
            height={height + 12}
            {...outline}
          />
        ) : null}
      </g>
    );
  }
  return (
    <g data-shape-id={shape.id} className="cursor-move">
      <circle cx={shape.x} cy={shape.y} r={m.pinRadius * 1.6} fill="transparent" />
      <circle
        cx={shape.x}
        cy={shape.y}
        r={m.pinRadius}
        fill={color}
        stroke="white"
        strokeWidth={Math.max(2, m.pinRadius / 6)}
      />
      <text
        x={shape.x}
        y={shape.y + m.pinRadius * 0.05}
        fill="white"
        fontFamily={FONT_FAMILY}
        fontSize={Math.round(m.pinRadius * 1.1)}
        fontWeight={700}
        textAnchor="middle"
        dominantBaseline="central"
      >
        {pinNumber(shapes, shape.id)}
      </text>
      {selected ? (
        <circle cx={shape.x} cy={shape.y} r={m.pinRadius + m.stroke * 2} {...outline} />
      ) : null}
    </g>
  );
}
