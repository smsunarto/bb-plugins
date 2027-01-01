// Pictures open in bb's ImageLightbox, like chat attachments (useViewer).
// Diagrams, which are drawings with parts to open, have the full-screen view
// here (FullScreen, ZoomPane). It shares pan and zoom with the inline diagram:
// wheel and trackpad pinch, drag, two-finger pinch, double tap. The geometry
// is zoomMath.ts.
//
// Touch goes through touch events, not pointer events: a browser cancels the
// pointers of a gesture it starts handling itself (a scroll beginning under
// two fingers), while touch events keep coming and can still be cancelled,
// which is also what stops iOS from zooming the whole page instead.
import {
  createContext,
  forwardRef,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type SyntheticEvent,
} from "react";
import { createPortal, flushSync } from "react-dom";
import {
  experimental_ImageLightbox as ImageLightbox,
  experimental_usePluginId,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { announceViewer, type AnnotatePicture } from "../../block/annotate";
import type { Size } from "../../../core/components/evidence/compare";
import { usePaneBounds } from "../../block/paneBounds";
import { useUiRuntime } from "../../block/runtime";
import { IconButton, type IconButtonProps } from "../kit/iconButton";
import { EASE_OUT_EXPO, reducedMotion, springTo, useMotionScope } from "../kit/motion";
import {
  addSample,
  clampView,
  dragView,
  FIT_VIEW,
  NO_OVERSCROLL,
  panBy,
  pinchView,
  placeDragged,
  placeImage,
  project,
  releaseVelocity,
  toggleZoom,
  viewAtPlacement,
  wheelZoomFactor,
  zoomAround,
  type Overscroll,
  type Placement,
  type Point,
  type Sample,
  type View,
} from "./zoomMath";

/** One picture the viewer can show. */
export interface Viewable {
  /** Null while it is still being read: it already counts, and shows as loading. */
  readonly url: string | null;
  readonly alt: string;
  readonly caption: string | null;
  /** For a web thumbnail, the source to read on activation through the runtime. */
  readonly originalUrl?: string;
  /**
   * The entry's identity in its component, such as a gallery tile's index,
   * stable while other entries load or leave. Lists that show pictures as
   * they arrive need it: the viewer keeps the shown entry by it.
   */
  readonly id?: string | number;
}

/** The entry `shown` names in `items`: by its id when it has one, else by URL, preferring the place it was at. */
function findShown(items: readonly Viewable[], shown: Shown): number {
  if (shown.id !== undefined) return items.findIndex((item) => item.id === shown.id);
  return items[shown.at]?.url === shown.url
    ? shown.at
    : items.findIndex((item) => item.url === shown.url);
}

interface Shown {
  readonly id: string | number | undefined;
  readonly url: string | null;
  readonly at: number;
}

/** The pane in client coordinates (as laid out, before any zoom) and the content's size at zoom 1. */
export interface PaneBox {
  readonly left: number;
  readonly top: number;
  readonly pane: Size;
  readonly content: Size;
}

interface PanZoomOptions {
  /** Where the pane and its content are now; null while there is nothing to zoom. */
  readonly measure: () => PaneBox | null;
  /** Draws the content at a placement (pane coordinates, scale per content pixel). */
  readonly draw: (placed: Placement, view: View) => void;
  /** Full screen, a plain wheel zooms; inline it scrolls the thread, and only a pinch or ⌘/Ctrl + wheel zooms. */
  readonly plainWheel: boolean;
  /** Double tap or double click zooms in at the point, or back to fit. */
  readonly doubleTap: boolean;
}

export interface PanZoom {
  readonly zoomed: boolean;
  readonly zoomBy: (factor: number) => void;
  readonly reset: () => void;
  /** Draws the current view again after the pane or the content changed size. */
  readonly redraw: () => void;
}

/** How far a press may travel and still be a tap. */
const TAP_SLOP_PX = 8;
const DOUBLE_TAP_MS = 320;
const DOUBLE_TAP_PX = 32;
const ZOOMED = 1.001;
/** How quickly a released pan coasts to rest or springs back from an edge (Apple's spring response, s). */
const COAST_RESPONSE = 0.5;

type Gesture =
  | {
      readonly kind: "pinch";
      readonly ids: readonly [number, number];
      readonly from: readonly [Point, Point];
      readonly start: View;
      readonly box: PaneBox;
    }
  | {
      readonly kind: "pan";
      readonly id: number;
      last: Point;
      samples: Sample[];
      readonly box: PaneBox;
    }
  | { readonly kind: "press"; readonly id: number; readonly start: Point };

/** Safari's trackpad pinch on macOS: no ctrl+wheel, a scale on gesture events instead. */
interface GestureEvent extends UIEvent {
  readonly scale: number;
  readonly clientX: number;
  readonly clientY: number;
}

/**
 * `samples` with the lift's position, when the finger moved after its last
 * sample. A lift where the last move left it adds nothing: its later time
 * would read as the finger slowing, though a flick leaves still moving.
 */
function withLift(samples: readonly Sample[], end: Sample): Sample[] {
  const last = samples[samples.length - 1];
  if (last !== undefined && Math.hypot(end.x - last.x, end.y - last.y) < 0.5) return [...samples];
  return addSample(samples, end);
}

/** Overscroll this small is rounding left by the edge clamp, not a pull past the edge. */
function pastEdge(overscroll: number): boolean {
  return Math.abs(overscroll) >= 0.5;
}

/** A control in the pane, such as the zoom bar's buttons: a press on it is meant for it, not a catch of the picture. */
function onControl(target: EventTarget | null): boolean {
  return (
    target instanceof Element && target.closest("button, a[href], input, select, textarea") !== null
  );
}

/**
 * Attributes that keep BB's mobile sidebar and side-panel swipes off an
 * element: BB's swipe recognizers skip touches that start inside them. Every
 * surface a finger drags or pinches needs them, or a sideways pan (or the
 * outer finger of a pinch) opens a panel instead.
 */
export const NO_BB_SWIPE = {
  "data-no-sidebar-swipe": "",
  "data-no-secondary-panel-swipe": "",
} as const;

/**
 * Pan and zoom of `surface`'s content. The caller says where the pane is and
 * draws; the view lives here, in a ref, so a gesture draws every frame
 * without rendering React. `zoomed` is state, for touch-action and controls.
 *
 * A drag (finger or mouse) stays under the pointer and past an edge pulls the
 * content on with rising resistance; let go, it coasts on at the release
 * velocity to where that projects, or springs back inside the edge. The next
 * press catches it where it is drawn.
 */
export function usePanZoom(surface: HTMLElement | null, options: PanZoomOptions): PanZoom {
  const latest = useRef(options);
  useLayoutEffect(() => {
    latest.current = options;
  });
  const view = useRef<View>(FIT_VIEW);
  // The drag past the edges, drawn rubber-banded on top of the view.
  const over = useRef<Overscroll>(NO_OVERSCROLL);
  // Stops a coast or spring-back in progress where it is drawn.
  const coasting = useRef<(() => void) | null>(null);
  const [zoomed, setZoomed] = useState(false);

  /** Stops a coast; true when there was one (the press caught a moving picture). */
  const stopCoast = useCallback(() => {
    const stop = coasting.current;
    coasting.current = null;
    stop?.();
    return stop !== null;
  }, []);

  /** Draws `next` (clamped) with the current overscroll, or with none when `keepOver` is false. */
  const show = useCallback(
    (next: View, box: PaneBox | null = latest.current.measure(), keepOver = false) => {
      if (box === null) return;
      const shown = clampView(next, box.pane, box.content);
      view.current = shown;
      if (!keepOver) over.current = NO_OVERSCROLL;
      latest.current.draw(placeDragged(shown, over.current, box.pane, box.content), shown);
      setZoomed(shown.zoom > ZOOMED);
    },
    [],
  );

  /**
   * Releases a drag at `velocity` (px/s): coasts on to where it projects, or
   * back inside an edge it was pulled past. The spring runs on the raw
   * position, which draws rubber-banded: flung into an edge, the picture
   * presses past it with resistance and comes back.
   */
  const coast = useCallback(
    (box: PaneBox, velocity: Point) => {
      stopCoast();
      const { pane, content } = box;
      const placed = placeImage(view.current, pane, content);
      const from = { x: placed.x + over.current.x, y: placed.y + over.current.y };
      // An axis pulled past its edge goes back to it; the other coasts on.
      const rest = panBy(
        view.current,
        pastEdge(over.current.x) ? 0 : project(velocity.x),
        pastEdge(over.current.y) ? 0 : project(velocity.y),
        pane,
        content,
      );
      const to = placeImage(rest, pane, content);
      const still = (axis: "x" | "y") =>
        Math.abs(to[axis] - from[axis]) < 0.5 && Math.abs(velocity[axis]) < 20;
      // Holding still, nothing coasts: the picture stays where it was let go, back inside its edges.
      if (reducedMotion()) {
        show(view.current, box);
        return;
      }
      if (still("x") && still("y")) {
        show(rest, box);
        return;
      }
      const zoom = view.current.zoom;
      coasting.current = springTo(
        [
          { from: from.x, to: to.x, velocity: velocity.x },
          { from: from.y, to: to.y, velocity: velocity.y },
        ],
        COAST_RESPONSE,
        ([x = to.x, y = to.y]) => {
          // Kept as a view and overscroll each frame, so a press mid-coast picks up from what is drawn.
          const at = viewAtPlacement(zoom, x, y, pane, content);
          view.current = at.view;
          over.current = at.over;
          latest.current.draw(placeDragged(at.view, at.over, pane, content), at.view);
        },
        () => {
          coasting.current = null;
          show(rest, box);
        },
      );
    },
    [show, stopCoast],
  );

  /** Drags the view by `dx`, `dy`, pulling past the edges with resistance. */
  const drag = useCallback(
    (box: PaneBox, dx: number, dy: number) => {
      const moved = dragView(view.current, over.current, dx, dy, box.pane, box.content);
      over.current = moved.over;
      show(moved.view, box, true);
    },
    [show],
  );

  const zoomBy = useCallback(
    (factor: number) => {
      stopCoast();
      const box = latest.current.measure();
      if (box !== null)
        show(
          zoomAround(
            view.current,
            factor,
            { x: box.pane.width / 2, y: box.pane.height / 2 },
            box.pane,
            box.content,
          ),
          box,
        );
    },
    [show, stopCoast],
  );
  const reset = useCallback(() => {
    stopCoast();
    show(FIT_VIEW);
  }, [show, stopCoast]);
  const redraw = useCallback(() => {
    stopCoast();
    show(view.current);
  }, [show, stopCoast]);

  useEffect(() => {
    if (surface === null) return;
    let gesture: Gesture | null = null;
    let travel = 0;
    // A drag or pinch ends in a click the content must not take as a tap.
    let swallowClick = false;
    let lastTap: { readonly time: number; readonly at: Point } | null = null;
    let mouse: {
      readonly id: number;
      last: Point;
      samples: Sample[];
      readonly box: PaneBox;
    } | null = null;
    let safari: { readonly start: View; readonly scale: number } | null = null;
    // Browsers follow a double tap with a dblclick of their own, which would toggle the zoom back.
    let touchedAt = Number.NEGATIVE_INFINITY;

    const local = (box: PaneBox, point: Point): Point => ({
      x: point.x - box.left,
      y: point.y - box.top,
    });
    const fingers = (event: TouchEvent) =>
      [...event.touches]
        .filter((touch) => touch.target instanceof Node && surface.contains(touch.target))
        .map((touch) => ({ id: touch.identifier, x: touch.clientX, y: touch.clientY }));

    const begin = (list: readonly { id: number; x: number; y: number }[], at: number) => {
      const box = latest.current.measure();
      if (box === null || list.length === 0) {
        gesture = null;
        return;
      }
      if (list.length >= 2) {
        const [a, b] = list as [
          { id: number; x: number; y: number },
          { id: number; x: number; y: number },
        ];
        gesture = {
          kind: "pinch",
          ids: [a.id, b.id],
          from: [local(box, a), local(box, b)],
          start: view.current,
          box,
        };
      } else if (view.current.zoom > ZOOMED) {
        const finger = list[0]!;
        gesture = {
          kind: "pan",
          id: finger.id,
          last: finger,
          samples: [{ x: finger.x, y: finger.y, t: at }],
          box,
        };
      } else {
        const finger = list[0]!;
        gesture = { kind: "press", id: finger.id, start: { x: finger.x, y: finger.y } };
      }
    };

    const onTouchStart = (event: TouchEvent) => {
      const list = fingers(event);
      if (list.length === 1) {
        // A new press: whatever the last gesture swallowed (a touch drag ends without a click) is over.
        travel = 0;
        swallowClick = false;
        // A finger that stops a coasting picture holds it; it is not a tap on what is under it (a zoom button still is).
        if (stopCoast() && !onControl(event.target)) {
          swallowClick = true;
          lastTap = null;
          travel = TAP_SLOP_PX;
        }
      }
      // Two fingers are ours: no page zoom, no scroll under them.
      if (list.length >= 2 && event.cancelable) event.preventDefault();
      begin(list, event.timeStamp);
    };

    const onTouchMove = (event: TouchEvent) => {
      const current = gesture;
      if (current === null) return;
      const list = fingers(event);
      if (current.kind === "pinch") {
        const a = list.find((finger) => finger.id === current.ids[0]);
        const b = list.find((finger) => finger.id === current.ids[1]);
        if (a === undefined || b === undefined) return;
        if (event.cancelable) event.preventDefault();
        travel += TAP_SLOP_PX;
        show(
          pinchView(
            current.start,
            current.from,
            [local(current.box, a), local(current.box, b)],
            current.box.pane,
            current.box.content,
          ),
          current.box,
          true,
        );
        return;
      }
      const finger = list.find((candidate) => candidate.id === current.id);
      if (finger === undefined) return;
      if (current.kind === "pan") {
        if (event.cancelable) event.preventDefault();
        travel += Math.hypot(finger.x - current.last.x, finger.y - current.last.y);
        current.samples = addSample(current.samples, {
          x: finger.x,
          y: finger.y,
          t: event.timeStamp,
        });
        drag(current.box, finger.x - current.last.x, finger.y - current.last.y);
        current.last = finger;
        return;
      }
      travel = Math.max(travel, Math.hypot(finger.x - current.start.x, finger.y - current.start.y));
    };

    /** Lets go of a drag or pinch, which coasts. The lift's own position counts, so a drag delivered in one move still lands where it ended. */
    const release = (current: Gesture, event: TouchEvent) => {
      if (current.kind === "pan") {
        const lifted = event.type === "touchend";
        const touch = [...event.changedTouches].find(
          (candidate) => candidate.identifier === current.id,
        );
        if (lifted && touch !== undefined)
          current.samples = withLift(current.samples, {
            x: touch.clientX,
            y: touch.clientY,
            t: event.timeStamp,
          });
        coast(
          current.box,
          lifted ? releaseVelocity(current.samples, event.timeStamp) : { x: 0, y: 0 },
        );
        return;
      }
      // A pinch, or a pinch back to fit that ends as a press: anything still pulled past an edge goes back.
      const box = current.kind === "pinch" ? current.box : latest.current.measure();
      if (
        box !== null &&
        (current.kind === "pinch" || pastEdge(over.current.x) || pastEdge(over.current.y))
      )
        coast(box, { x: 0, y: 0 });
    };

    /** A tap: the second of a quick pair zooms in at it, or back to fit. */
    const tap = (at: Point, now: number) => {
      if (!latest.current.doubleTap) return;
      const double =
        lastTap !== null &&
        now - lastTap.time < DOUBLE_TAP_MS &&
        Math.hypot(at.x - lastTap.at.x, at.y - lastTap.at.y) < DOUBLE_TAP_PX;
      if (!double) {
        lastTap = { time: now, at };
        return;
      }
      lastTap = null;
      const box = latest.current.measure();
      if (box !== null) show(toggleZoom(view.current, local(box, at), box.pane, box.content), box);
    };

    const onTouchEnd = (event: TouchEvent) => {
      touchedAt = event.timeStamp;
      const current = gesture;
      const list = fingers(event);
      if (list.length > 0) {
        // A pinch that lost a finger carries on as a pan of the one left.
        if (current?.kind === "pinch") begin(list.slice(0, 1), event.timeStamp);
        return;
      }
      gesture = null;
      const ended = event.changedTouches[0];
      if (current === null) return;
      release(current, event);
      if (ended === undefined) return;
      if (travel >= TAP_SLOP_PX || current.kind === "pinch") {
        swallowClick = current.kind !== "press" || swallowClick;
        lastTap = null;
        return;
      }
      tap({ x: ended.clientX, y: ended.clientY }, event.timeStamp);
    };

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      swallowClick = false;
      // A press that stops a coasting picture holds it, and is no click (on a zoom button it still is).
      const caught = stopCoast();
      if (caught && !onControl(event.target)) swallowClick = true;
      const box = latest.current.measure();
      if (box === null) return;
      if (event.button !== 0 || view.current.zoom <= ZOOMED) {
        // No drag follows: a picture caught past an edge goes back inside it.
        if (caught) coast(box, { x: 0, y: 0 });
        return;
      }
      travel = swallowClick ? TAP_SLOP_PX : 0;
      mouse = {
        id: event.pointerId,
        last: { x: event.clientX, y: event.clientY },
        samples: [{ x: event.clientX, y: event.clientY, t: event.timeStamp }],
        box,
      };
    };
    const onPointerMove = (event: PointerEvent) => {
      if (mouse === null || mouse.id !== event.pointerId) return;
      const dx = event.clientX - mouse.last.x;
      const dy = event.clientY - mouse.last.y;
      travel += Math.hypot(dx, dy);
      // Captured only once it is a drag, so a plain click still reaches what is under it.
      if (travel >= TAP_SLOP_PX && !surface.hasPointerCapture(event.pointerId))
        surface.setPointerCapture(event.pointerId);
      mouse.last = { x: event.clientX, y: event.clientY };
      mouse.samples = addSample(mouse.samples, {
        x: event.clientX,
        y: event.clientY,
        t: event.timeStamp,
      });
      drag(mouse.box, dx, dy);
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (mouse === null || mouse.id !== event.pointerId) return;
      const { box, samples } = mouse;
      mouse = null;
      if (travel >= TAP_SLOP_PX) swallowClick = true;
      coast(
        box,
        event.type === "pointerup" ? releaseVelocity(samples, event.timeStamp) : { x: 0, y: 0 },
      );
    };

    const onClick = (event: MouseEvent) => {
      if (!swallowClick) return;
      swallowClick = false;
      event.preventDefault();
      event.stopPropagation();
    };

    const onDoubleClick = (event: MouseEvent) => {
      if (!latest.current.doubleTap || event.timeStamp - touchedAt < 1000) return;
      const box = latest.current.measure();
      if (box === null) return;
      event.preventDefault();
      stopCoast();
      show(
        toggleZoom(
          view.current,
          local(box, { x: event.clientX, y: event.clientY }),
          box.pane,
          box.content,
        ),
        box,
      );
    };

    const onWheel = (event: WheelEvent) => {
      const box = latest.current.measure();
      if (box === null) return;
      // Wheel steps don't rubber-band: a picture still springing back lands inside its edges first.
      if (stopCoast()) show(view.current, box);
      const at = local(box, { x: event.clientX, y: event.clientY });
      if (event.ctrlKey || event.metaKey || latest.current.plainWheel) {
        event.preventDefault();
        show(
          zoomAround(
            view.current,
            wheelZoomFactor(event.deltaY, event.deltaMode, box.pane.height),
            at,
            box.pane,
            box.content,
          ),
          box,
        );
        return;
      }
      if (view.current.zoom <= ZOOMED) return;
      const lines = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? box.pane.height : 1;
      const next = panBy(
        view.current,
        -event.deltaX * lines,
        -event.deltaY * lines,
        box.pane,
        box.content,
      );
      // At an edge the page scrolls on, as everywhere else in the conversation.
      if (Math.abs(next.cx - view.current.cx) < 1e-6 && Math.abs(next.cy - view.current.cy) < 1e-6)
        return;
      event.preventDefault();
      show(next, box);
    };

    // iOS sends these with its touches (the touch pinch zooms); desktop Safari only these.
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      if (gesture === null) stopCoast();
      safari =
        gesture === null
          ? { start: view.current, scale: (event as GestureEvent).scale || 1 }
          : null;
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const box = latest.current.measure();
      if (safari === null || gesture !== null || box === null) return;
      const { scale, clientX, clientY } = event as GestureEvent;
      show(
        zoomAround(
          safari.start,
          scale / safari.scale,
          local(box, { x: clientX, y: clientY }),
          box.pane,
          box.content,
        ),
        box,
      );
    };

    const touch = { passive: false } as const;
    for (const [name, value] of Object.entries(NO_BB_SWIPE)) surface.setAttribute(name, value);
    surface.addEventListener("touchstart", onTouchStart, touch);
    surface.addEventListener("touchmove", onTouchMove, touch);
    surface.addEventListener("touchend", onTouchEnd);
    surface.addEventListener("touchcancel", onTouchEnd);
    surface.addEventListener("pointerdown", onPointerDown);
    surface.addEventListener("pointermove", onPointerMove);
    surface.addEventListener("pointerup", onPointerEnd);
    surface.addEventListener("pointercancel", onPointerEnd);
    surface.addEventListener("click", onClick, true);
    surface.addEventListener("dblclick", onDoubleClick);
    surface.addEventListener("wheel", onWheel, touch);
    surface.addEventListener("gesturestart", onGestureStart, touch);
    surface.addEventListener("gesturechange", onGestureChange, touch);
    return () => {
      surface.removeEventListener("touchstart", onTouchStart);
      surface.removeEventListener("touchmove", onTouchMove);
      surface.removeEventListener("touchend", onTouchEnd);
      surface.removeEventListener("touchcancel", onTouchEnd);
      surface.removeEventListener("pointerdown", onPointerDown);
      surface.removeEventListener("pointermove", onPointerMove);
      surface.removeEventListener("pointerup", onPointerEnd);
      surface.removeEventListener("pointercancel", onPointerEnd);
      surface.removeEventListener("click", onClick, true);
      surface.removeEventListener("dblclick", onDoubleClick);
      surface.removeEventListener("wheel", onWheel);
      surface.removeEventListener("gesturestart", onGestureStart);
      surface.removeEventListener("gesturechange", onGestureChange);
      for (const name of Object.keys(NO_BB_SWIPE)) surface.removeAttribute(name);
      stopCoast();
    };
  }, [surface, show, coast, drag, stopCoast]);

  return { zoomed, zoomBy, reset, redraw };
}

const ZOOM_STEP = 1.5;

/** The zoom bar's buttons: a size down from the top bar's, except under a finger. */
const ZOOM_BUTTON = "size-9 max-md:size-11 pointer-coarse:size-11";

/** A round icon control in the viewer's bars. */
const VIEWER_BUTTON =
  "size-11 rounded-full bg-surface-recessed text-foreground hover:bg-state-hover [&_[data-icon-root]]:size-4 [&_svg]:size-4";

export const ViewerButton = forwardRef<HTMLButtonElement, IconButtonProps>(function ViewerButton(
  { className, ...props },
  ref,
) {
  return <IconButton ref={ref} className={cn(VIEWER_BUTTON, className)} {...props} />;
});

/**
 * A zoomable pane filling the viewer: `children` drawn at `content`'s size
 * (its natural size) and fitted, then zoomed and panned. Zoom buttons float
 * at its foot. A tap on the pane around the content is `onBackdropTap`.
 */
export function ZoomPane({
  content,
  onBackdropTap,
  children,
}: {
  content: Size;
  onBackdropTap: () => void;
  children: ReactNode;
}) {
  const [pane, setPane] = useState<HTMLDivElement | null>(null);
  const media = useRef<HTMLDivElement>(null);
  const zoom = usePanZoom(pane, {
    measure: () => {
      if (pane === null) return null;
      const rect = pane.getBoundingClientRect();
      return {
        left: rect.left,
        top: rect.top,
        pane: { width: pane.clientWidth, height: pane.clientHeight },
        content,
      };
    },
    draw: (placed) => {
      if (media.current !== null)
        media.current.style.transform = `translate(${placed.x}px, ${placed.y}px) scale(${placed.scale})`;
    },
    plainWheel: true,
    doubleTap: true,
  });
  const { redraw } = zoom;

  useLayoutEffect(() => {
    if (pane === null) return;
    redraw();
    const observer = new ResizeObserver(redraw);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [pane, content, redraw]);

  return (
    <div
      ref={setPane}
      data-genui-viewer-pane=""
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget) onBackdropTap();
      }}
      className={cn(
        "relative min-h-0 flex-1 touch-none select-none overflow-hidden",
        zoom.zoomed && "cursor-grab active:cursor-grabbing",
      )}
    >
      <div
        ref={media}
        data-genui-viewer-media=""
        className="absolute left-0 top-0 origin-top-left"
        style={{ width: content.width, height: content.height }}
      >
        {children}
      </div>
      <fieldset
        aria-label="Zoom"
        className="absolute bottom-3 left-1/2 m-0 flex min-w-0 -translate-x-1/2 items-center gap-1 rounded-full border-0 bg-surface-scrim/90 p-1 shadow-sm backdrop-blur-md"
      >
        <ViewerButton
          label="Zoom out"
          tooltip="Zoom out (−)"
          disabled={!zoom.zoomed}
          onClick={() => zoom.zoomBy(1 / ZOOM_STEP)}
          className={ZOOM_BUTTON}
        >
          <Icon name="ZoomOut" aria-hidden />
        </ViewerButton>
        <ViewerButton
          label="Zoom in"
          tooltip="Zoom in (+)"
          onClick={() => zoom.zoomBy(ZOOM_STEP)}
          className={ZOOM_BUTTON}
        >
          <Icon name="ZoomIn" aria-hidden />
        </ViewerButton>
        <ViewerButton
          label="Reset zoom"
          tooltip="Fit (0)"
          disabled={!zoom.zoomed}
          onClick={zoom.reset}
          className={ZOOM_BUTTON}
        >
          <Icon name="RotateCcw" aria-hidden />
        </ViewerButton>
      </fieldset>
    </div>
  );
}

const stop = (event: SyntheticEvent) => event.stopPropagation();
/** Except from a dialog opened over the viewer: bb's lightbox hears its keys on the window. */
const stopOwnKey = (event: KeyboardEvent) => {
  if (event.currentTarget.contains(event.target as Node)) event.stopPropagation();
};

/**
 * The full-screen shell: a top bar (`actions`, close) over the pane. Closed by
 * Escape, the close button or a tap on the shell itself; focus stays inside
 * while open and the page under it doesn't scroll. With threads side by side
 * (or stacked) in BB it covers the pane the block is in, and the rest of the
 * window dims and closes it on a tap. Portaled to the body with the plugin's
 * scope attributes so its styles still apply. `onKeyDown` sees keys first and
 * takes one by preventing its default. `picture` is what Annotate opens; the
 * image annotator puts its button beside close (annotate.ts), where bb's
 * lightbox has it, so the close button sits exactly where the lightbox's does.
 */
export function FullScreen({
  label,
  actions,
  picture,
  onKeyDown,
  onClose,
  children,
}: {
  label: string;
  actions?: ReactNode;
  picture: AnnotatePicture;
  onKeyDown?: (event: KeyboardEvent) => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const pluginId = experimental_usePluginId();
  const motion = useMotionScope();
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  // Stays where the view was opened from, so the view finds the pane around it.
  const anchor = useRef<HTMLSpanElement>(null);
  const bounds = usePaneBounds(anchor, true);

  useLayoutEffect(() => {
    // Not the close button: focus would open its tooltip, which takes the first Escape.
    dialog.current?.focus();
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = "hidden";
    if (!reducedMotion()) {
      dialog.current?.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: 180,
        easing: EASE_OUT_EXPO,
      });
    }
    // A dialog the viewer was opened from hands focus back to its trigger as it closes; keep it here,
    // but not from a dialog opened over the viewer (a detail's picture, the annotator).
    const keep = (event: FocusEvent) => {
      const { target } = event;
      if (
        !(target instanceof Element) ||
        dialog.current === null ||
        dialog.current.contains(target)
      )
        return;
      const over =
        (dialog.current.compareDocumentPosition(target) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      if (!over || target.closest('[role="dialog"]') === null) dialog.current.focus();
    };
    document.addEventListener("focusin", keep);
    return () => {
      document.removeEventListener("focusin", keep);
      root.style.overflow = overflow;
    };
  }, []);

  const latestPicture = useRef(picture);
  useLayoutEffect(() => {
    latestPicture.current = picture;
  });
  useEffect(() => {
    if (dialog.current === null || close.current === null) return;
    const open = new AbortController();
    announceViewer({
      dialog: dialog.current,
      close: close.current,
      signal: open.signal,
      picture: () => latestPicture.current(),
    });
    return () => open.abort();
  }, []);

  // A tap on the shell itself (not its bar, picture or controls) closes it.
  useEffect(() => {
    const shell = dialog.current;
    if (shell === null) return;
    const onShellClick = (event: MouseEvent) => {
      if (event.target === shell) onClose();
    };
    shell.addEventListener("click", onShellClick);
    return () => shell.removeEventListener("click", onShellClick);
  }, [onClose]);

  const keyDown = (event: KeyboardEvent) => {
    // React also bubbles keys here from a dialog opened over the viewer, which handles its own.
    if (!event.currentTarget.contains(event.target as Node)) return;
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "Tab") {
      const focusable = [
        ...(dialog.current?.querySelectorAll<HTMLElement>(
          "button:not(:disabled), a[href], [tabindex='0']",
        ) ?? []),
      ];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (
        event.shiftKey &&
        (document.activeElement === first || document.activeElement === dialog.current)
      ) {
        event.preventDefault();
        last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first?.focus();
      }
    }
  };

  const portal = createPortal(
    // pointer-events: a modal Radix dialog (Entity's detail) leaves the body unclickable until its exit ends.
    // React bubbles a portal's events through the component that opened it: a
    // click or key in here must not toggle a row, close a panel or pick a pin there.
    <div
      {...motion}
      data-bb-plugin={pluginId}
      {...{ [`data-bb-plugin-scope-${pluginId}`]: "" }}
      data-bb-plugin-root=""
      data-bb-portaled-overlay=""
      data-bb-image-preview-ignore=""
      role="presentation"
      style={{ pointerEvents: "auto" }}
      onClick={stop}
      onDoubleClick={stop}
      onKeyDown={stopOwnKey}
      onPointerDown={stop}
      onPointerUp={stop}
      onMouseDown={stop}
    >
      {bounds === null ? null : (
        <div aria-hidden className="fixed inset-0 z-50 bg-black/40" onClick={onClose} />
      )}
      {/* Shown with `open`, not showModal(): the page's own focus trap and Escape stay in charge. */}
      <dialog
        ref={dialog}
        open
        aria-modal="true"
        aria-label={label}
        data-genui-viewer=""
        // Focusable, so a press on the picture keeps focus (and Escape, arrows) in here.
        tabIndex={-1}
        onKeyDown={keyDown}
        // BB's own dialog layer, so one opened from in here (a detail's picture, the annotator) covers it.
        className="fixed inset-0 z-50 m-0 flex h-auto max-h-none w-auto max-w-none select-none flex-col overflow-hidden overscroll-none border-0 bg-background p-0 text-foreground outline-none"
        style={bounds === null ? undefined : { ...bounds, right: "auto", bottom: "auto" }}
      >
        {/* The insets, size and gap of bb's lightbox buttons. */}
        <div className="flex shrink-0 items-center justify-end gap-2 pb-2 pl-2 pr-[max(0.5rem,env(safe-area-inset-right))] pt-[max(0.5rem,env(safe-area-inset-top))]">
          {actions}
          <ViewerButton ref={close} label="Close" tooltip="Close (Esc)" onClick={onClose}>
            <Icon name="X" />
          </ViewerButton>
        </div>
        {children}
      </dialog>
    </div>,
    document.body,
  );
  return (
    <>
      <span ref={anchor} hidden />
      {portal}
    </>
  );
}

/** Keyed by original URL. Navigating or closing drops any late result.
 * Keep bb's loading lightbox empty until the original is available so
 * Annotate can never pick up the inline thumbnail.
 */
function OriginalPhoto({
  src,
  children,
  dismiss,
}: {
  src: string;
  children: (url: string | null) => ReactNode;
  dismiss: () => void;
}) {
  const { loadImage } = useUiRuntime();
  const [url, setUrl] = useState(() => {
    const cached = loadImage?.peek(src);
    return cached?.ok ? cached.url : null;
  });
  const close = useRef(dismiss);
  useLayoutEffect(() => {
    close.current = dismiss;
  });
  useEffect(() => {
    if (url !== null) return;
    let live = true;
    void (async () => {
      const result = await loadImage?.(src, "viewer-original");
      if (!live) return;
      if (result?.ok) setUrl(result.url);
      else {
        close.current();
        toast.error(`Couldn't load the original photo: ${result?.error ?? "Images unavailable"}`);
      }
    })();
    return () => {
      live = false;
    };
  }, [src, loadImage, url]);
  return children(url);
}

/**
 * A component's pictures in bb's lightbox. `open(index, opener)` shows one;
 * closing gives focus back to the opener, then calls `onClose`. The entry
 * shown is kept by its `id` (else by URL and place), so pictures that finish
 * loading meanwhile don't move it, and repeats of one picture are still
 * separate pages.
 */
export function useViewer(items: readonly Viewable[], onClose?: () => void) {
  const [shown, setShown] = useState<Shown | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const index = shown === null ? -1 : findShown(items, shown);
  const show = (at: number) => {
    const item = items[at];
    setShown(item === undefined ? null : { id: item.id, url: item.url, at });
  };
  const open = (at: number, from: HTMLElement | null) => {
    opener.current = from;
    show(at);
  };
  const close = () => {
    flushSync(() => setShown(null));
    opener.current?.focus({ preventScroll: true });
    onClose?.();
  };
  const current = items[index];
  const many = items.length > 1;
  const render = (url: string | null) =>
    current === undefined ? null : (
      <ImageLightbox
        isOpen
        imageSrc={url}
        imageAlt={current.alt || current.caption || `Image ${index + 1}`}
        title={current.caption || current.alt || "Image preview"}
        hasMultipleImages={many}
        navigationStatus={many ? `${index + 1} / ${items.length}` : undefined}
        previousDisabled={index === 0}
        nextDisabled={index === items.length - 1}
        onPrevious={() => show(index - 1)}
        onNext={() => show(index + 1)}
        onClose={close}
      />
    );
  return {
    open,
    viewer: current?.originalUrl ? (
      <OriginalPhoto key={current.originalUrl} src={current.originalUrl} dismiss={close}>
        {render}
      </OriginalPhoto>
    ) : (
      render(current?.url ?? null)
    ),
  };
}

interface Group {
  readonly show: (order: number, picture: Viewable | null) => void;
  readonly open: (order: number, opener: HTMLElement) => void;
}

const GroupContext = createContext<Group | null>(null);

/**
 * One component's pictures that separate children load (evidence images, an
 * option's picture), viewed together: each registers with
 * `useGroupPicture`, and the viewer steps through them in their `order`.
 */
export function ViewerGroup({ children }: { children: ReactNode }) {
  const [pictures, setPictures] = useState<ReadonlyMap<number, Viewable>>(() => new Map());
  const items = [...pictures].sort(([a], [b]) => a - b).map(([, picture]) => picture);
  const { open, viewer } = useViewer(items);
  const latest = useRef({ items, open });
  useLayoutEffect(() => {
    latest.current = { items, open };
  });
  const group = useMemo<Group>(
    () => ({
      show: (order, picture) =>
        setPictures((previous) => {
          const before = previous.get(order);
          if (
            picture === null
              ? before === undefined
              : before?.url === picture.url &&
                before.alt === picture.alt &&
                before.caption === picture.caption
          ) {
            return previous;
          }
          const next = new Map(previous);
          if (picture === null) next.delete(order);
          else next.set(order, picture);
          return next;
        }),
      open: (order, opener) =>
        latest.current.open(
          latest.current.items.findIndex((item) => item.id === order),
          opener,
        ),
    }),
    [],
  );
  return (
    <GroupContext value={group}>
      {children}
      {viewer}
    </GroupContext>
  );
}

/** Registers a picture (null when it can't be shown, its url null while it is read) with the ViewerGroup around it; returns what opens it there. */
export function useGroupPicture(
  order: number,
  picture: Viewable | null,
): (opener: HTMLElement) => void {
  const group = useContext(GroupContext);
  if (group === null) throw new Error("useGroupPicture needs a ViewerGroup around it");
  const { url, alt = "", caption = null } = picture ?? {};
  useEffect(() => {
    group.show(order, url === undefined ? null : { id: order, url, alt, caption });
    return () => group.show(order, null);
  }, [group, order, url, alt, caption]);
  return (opener) => {
    if (url != null) group.open(order, opener);
  };
}
