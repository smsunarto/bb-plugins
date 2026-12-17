// Direct picture clicks use bb’s ImageLightbox, like chat attachments.
// Explicit expansion and diagrams use GenUI’s full-screen viewer.
// The viewer shares pan and zoom with the inline
// diagram: wheel and trackpad pinch, drag, two-finger pinch, double tap.
// The geometry is zoomMath.ts.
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
  type RefObject,
  type SyntheticEvent,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { experimental_ImageLightbox as ImageLightbox, experimental_usePluginId } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@/lib/utils";
import type { Size } from "../../core/compare";
import { usePaneBounds } from "../paneBounds";
import { useUiRuntime } from "../runtime";
import { Button } from "@bb-plugins/ui/button";
import { IconButton, WithTooltip, type IconButtonProps } from "./iconButton";
import { EASE_OUT_EXPO, reducedMotion, springTo, useMotionScope } from "./motion";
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
  rubberBand,
  toggleZoom,
  unRubberBand,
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
  readonly url: string;
  readonly alt: string;
  readonly caption: string | null;
  /** For a web thumbnail, the source to read on activation through the runtime. */
  readonly originalUrl?: string;
  /** Under the caption: a found photo's credit. */
  readonly credit?: ReactNode;
  /** A file of the thread, which the viewer offers to open in BB. */
  readonly path?: string;
  /**
   * The entry's identity in its component, such as a gallery tile's index,
   * stable while other entries load or leave. Lists that show pictures as
   * they arrive need it: the viewer keeps the shown entry and its zoom by it.
   */
  readonly id?: string | number;
}

/** The entry `shown` names in `items`: by its id when it has one, else by URL, preferring the place it was at. */
function findShown(items: readonly Viewable[], shown: Shown): number {
  if (shown.id !== undefined) return items.findIndex((item) => item.id === shown.id);
  return items[shown.at]?.url === shown.url ? shown.at : items.findIndex((item) => item.url === shown.url);
}

interface Shown {
  readonly id: string | number | undefined;
  readonly url: string;
  readonly at: number;
}

/** The pane in client coordinates (as laid out, before any zoom) and the content's size at zoom 1. */
export interface PaneBox {
  readonly left: number;
  readonly top: number;
  readonly pane: Size;
  readonly content: Size;
}

/** A one-finger drag on the fitted picture, which the viewer turns into paging or closing. */
export interface SwipeHandlers {
  /** A finger landed on the fitted picture: stop a settle where it is drawn. True when the picture was moving, so the finger now holds it. */
  readonly hold: () => boolean;
  /** The finger has moved past the tap slop, mostly along `axis`. */
  readonly start: (axis: "x" | "y") => void;
  /** Where it is now, from the edge of the slop the drag left from. */
  readonly move: (dx: number, dy: number) => void;
  /** Lifted at `velocity` (px/s), or null when the drag was cancelled (a second finger, the browser taking it over). */
  readonly end: (velocity: Point | null) => void;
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
  /** One-finger drags while fitted, followed as they move (the viewer pages or closes on them). */
  readonly swipe?: SwipeHandlers;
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
  | { readonly kind: "pinch"; readonly ids: readonly [number, number]; readonly from: readonly [Point, Point]; readonly start: View; readonly box: PaneBox }
  | { readonly kind: "pan"; readonly id: number; last: Point; samples: Sample[]; readonly box: PaneBox }
  | {
      readonly kind: "press";
      readonly id: number;
      readonly start: Point;
      /** When the finger landed, so a swipe's velocity counts its first stretch. */
      readonly at: number;
      /** It landed on a settling picture and holds it. */
      held: boolean;
      swipe: { readonly from: Point; samples: Sample[] } | null;
    };
type Press = Extract<Gesture, { kind: "press" }>;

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
  return target instanceof Element && target.closest("button, a[href], input, select, textarea") !== null;
}

/** A fitted one-finger drag, handed to the viewer's swipe once it has travelled past the slop. */
function followSwipe(swipe: SwipeHandlers | undefined, current: Press, finger: Point, event: TouchEvent, travel: number): void {
  if (swipe === undefined) return;
  if (current.swipe === null) {
    if (travel < TAP_SLOP_PX) return;
    // Past the slop the drag commits to an axis. It follows from the slop's edge, so the picture
    // doesn't jump by the slop at the start, and one long move still carries all of its travel
    // but the slop; the landing counts as the first velocity sample.
    const dx = finger.x - current.start.x;
    const dy = finger.y - current.start.y;
    const reach = Math.min(1, TAP_SLOP_PX / (Math.hypot(dx, dy) || 1));
    current.swipe = { from: { x: current.start.x + dx * reach, y: current.start.y + dy * reach }, samples: [{ ...current.start, t: current.at }] };
    swipe.start(Math.abs(dx) > Math.abs(dy) ? "x" : "y");
  }
  if (event.cancelable) event.preventDefault();
  current.swipe.samples = addSample(current.swipe.samples, { x: finger.x, y: finger.y, t: event.timeStamp });
  swipe.move(finger.x - current.swipe.from.x, finger.y - current.swipe.from.y);
}

/**
 * Attributes that keep BB's mobile sidebar and side-panel swipes off an
 * element: BB's swipe recognizers skip touches that start inside them. Every
 * surface a finger drags or pinches needs them, or a sideways pan (or the
 * outer finger of a pinch) opens a panel instead.
 */
export const NO_BB_SWIPE = { "data-no-sidebar-swipe": "", "data-no-secondary-panel-swipe": "" } as const;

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
  const show = useCallback((next: View, box: PaneBox | null = latest.current.measure(), keepOver = false) => {
    if (box === null) return;
    const shown = clampView(next, box.pane, box.content);
    view.current = shown;
    if (!keepOver) over.current = NO_OVERSCROLL;
    latest.current.draw(placeDragged(shown, over.current, box.pane, box.content), shown);
    setZoomed(shown.zoom > ZOOMED);
  }, []);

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
      const rest = panBy(view.current, pastEdge(over.current.x) ? 0 : project(velocity.x), pastEdge(over.current.y) ? 0 : project(velocity.y), pane, content);
      const to = placeImage(rest, pane, content);
      const still = (axis: "x" | "y") => Math.abs(to[axis] - from[axis]) < 0.5 && Math.abs(velocity[axis]) < 20;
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
      if (box !== null) show(zoomAround(view.current, factor, { x: box.pane.width / 2, y: box.pane.height / 2 }, box.pane, box.content), box);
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
    let mouse: { readonly id: number; last: Point; samples: Sample[]; readonly box: PaneBox } | null = null;
    let safari: { readonly start: View; readonly scale: number } | null = null;
    // Browsers follow a double tap with a dblclick of their own, which would toggle the zoom back.
    let touchedAt = Number.NEGATIVE_INFINITY;

    const local = (box: PaneBox, point: Point): Point => ({ x: point.x - box.left, y: point.y - box.top });
    const fingers = (event: TouchEvent) =>
      [...event.touches]
        .filter((touch) => touch.target instanceof Node && surface.contains(touch.target))
        .map((touch) => ({ id: touch.identifier, x: touch.clientX, y: touch.clientY }));

    const begin = (list: readonly { id: number; x: number; y: number }[], at: number) => {
      // A second finger ends a swipe where it is: the viewer puts the picture back.
      if (gesture?.kind === "press" && (gesture.swipe !== null || gesture.held)) latest.current.swipe?.end(null);
      const box = latest.current.measure();
      if (box === null || list.length === 0) {
        gesture = null;
        return;
      }
      if (list.length >= 2) {
        const [a, b] = list as [{ id: number; x: number; y: number }, { id: number; x: number; y: number }];
        gesture = { kind: "pinch", ids: [a.id, b.id], from: [local(box, a), local(box, b)], start: view.current, box };
      } else if (view.current.zoom > ZOOMED) {
        const finger = list[0]!;
        gesture = { kind: "pan", id: finger.id, last: finger, samples: [{ x: finger.x, y: finger.y, t: at }], box };
      } else {
        const finger = list[0]!;
        gesture = { kind: "press", id: finger.id, start: { x: finger.x, y: finger.y }, at, held: false, swipe: null };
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
      // A finger on a settling picture stops it under the finger at once, not after the slop.
      if (gesture?.kind === "press" && !onControl(event.target) && latest.current.swipe?.hold() === true) {
        gesture.held = true;
        swallowClick = true;
        lastTap = null;
      }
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
        show(pinchView(current.start, current.from, [local(current.box, a), local(current.box, b)], current.box.pane, current.box.content), current.box, true);
        return;
      }
      const finger = list.find((candidate) => candidate.id === current.id);
      if (finger === undefined) return;
      if (current.kind === "pan") {
        if (event.cancelable) event.preventDefault();
        travel += Math.hypot(finger.x - current.last.x, finger.y - current.last.y);
        current.samples = addSample(current.samples, { x: finger.x, y: finger.y, t: event.timeStamp });
        drag(current.box, finger.x - current.last.x, finger.y - current.last.y);
        current.last = finger;
        return;
      }
      travel = Math.max(travel, Math.hypot(finger.x - current.start.x, finger.y - current.start.y));
      followSwipe(latest.current.swipe, current, finger, event, travel);
    };

    /**
     * Lets go of a drag: a swipe hands its velocity to the viewer, a pan or pinch coasts. The
     * lift's own position counts, so a drag delivered in one move still lands where it ended.
     * True for a swipe or a held picture, which is done with.
     */
    const release = (current: Gesture, event: TouchEvent): boolean => {
      const lifted = event.type === "touchend";
      const touch = [...event.changedTouches].find((candidate) => current.kind !== "pinch" && candidate.identifier === current.id);
      const end = touch === undefined ? null : { x: touch.clientX, y: touch.clientY, t: event.timeStamp };
      if (current.kind === "pan") {
        if (lifted && end !== null) current.samples = withLift(current.samples, end);
        coast(current.box, lifted ? releaseVelocity(current.samples, event.timeStamp) : { x: 0, y: 0 });
        return false;
      }
      if (current.kind === "pinch") {
        coast(current.box, { x: 0, y: 0 });
        return false;
      }
      return releasePress(current, lifted ? end : null, event.timeStamp);
    };

    /** A press lifted (at `end`) or cancelled (null). */
    const releasePress = (current: Press, end: Sample | null, at: number): boolean => {
      const swipe = latest.current.swipe;
      if (current.swipe !== null) {
        swallowClick = true;
        lastTap = null;
        if (end !== null) {
          current.swipe.samples = withLift(current.swipe.samples, end);
          swipe?.move(end.x - current.swipe.from.x, end.y - current.swipe.from.y);
        }
        swipe?.end(end === null ? null : releaseVelocity(current.swipe.samples, at));
        return true;
      }
      if (current.held) {
        // Held still and let go: it settles from where the finger stopped it.
        swipe?.end(end === null ? null : { x: 0, y: 0 });
        return true;
      }
      // A pinch back to fit ends as a press: anything still pulled past an edge goes back.
      const box = latest.current.measure();
      if (box !== null && (pastEdge(over.current.x) || pastEdge(over.current.y))) coast(box, { x: 0, y: 0 });
      return false;
    };

    /** A tap: the second of a quick pair zooms in at it, or back to fit. */
    const tap = (at: Point, now: number) => {
      if (!latest.current.doubleTap) return;
      const double = lastTap !== null && now - lastTap.time < DOUBLE_TAP_MS && Math.hypot(at.x - lastTap.at.x, at.y - lastTap.at.y) < DOUBLE_TAP_PX;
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
      if (current === null || release(current, event) || ended === undefined) return;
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
      mouse = { id: event.pointerId, last: { x: event.clientX, y: event.clientY }, samples: [{ x: event.clientX, y: event.clientY, t: event.timeStamp }], box };
    };
    const onPointerMove = (event: PointerEvent) => {
      if (mouse === null || mouse.id !== event.pointerId) return;
      const dx = event.clientX - mouse.last.x;
      const dy = event.clientY - mouse.last.y;
      travel += Math.hypot(dx, dy);
      // Captured only once it is a drag, so a plain click still reaches what is under it.
      if (travel >= TAP_SLOP_PX && !surface.hasPointerCapture(event.pointerId)) surface.setPointerCapture(event.pointerId);
      mouse.last = { x: event.clientX, y: event.clientY };
      mouse.samples = addSample(mouse.samples, { x: event.clientX, y: event.clientY, t: event.timeStamp });
      drag(mouse.box, dx, dy);
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (mouse === null || mouse.id !== event.pointerId) return;
      const { box, samples } = mouse;
      mouse = null;
      if (travel >= TAP_SLOP_PX) swallowClick = true;
      coast(box, event.type === "pointerup" ? releaseVelocity(samples, event.timeStamp) : { x: 0, y: 0 });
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
      show(toggleZoom(view.current, local(box, { x: event.clientX, y: event.clientY }), box.pane, box.content), box);
    };

    const onWheel = (event: WheelEvent) => {
      const box = latest.current.measure();
      if (box === null) return;
      // Wheel steps don't rubber-band: a picture still springing back lands inside its edges first.
      if (stopCoast()) show(view.current, box);
      const at = local(box, { x: event.clientX, y: event.clientY });
      if (event.ctrlKey || event.metaKey || latest.current.plainWheel) {
        event.preventDefault();
        show(zoomAround(view.current, wheelZoomFactor(event.deltaY, event.deltaMode, box.pane.height), at, box.pane, box.content), box);
        return;
      }
      if (view.current.zoom <= ZOOMED) return;
      const lines = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? box.pane.height : 1;
      const next = panBy(view.current, -event.deltaX * lines, -event.deltaY * lines, box.pane, box.content);
      // At an edge the page scrolls on, as everywhere else in the conversation.
      if (Math.abs(next.cx - view.current.cx) < 1e-6 && Math.abs(next.cy - view.current.cy) < 1e-6) return;
      event.preventDefault();
      show(next, box);
    };

    // iOS sends these with its touches (the touch pinch zooms); desktop Safari only these.
    const onGestureStart = (event: Event) => {
      event.preventDefault();
      if (gesture === null) stopCoast();
      safari = gesture === null ? { start: view.current, scale: (event as GestureEvent).scale || 1 } : null;
    };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const box = latest.current.measure();
      if (safari === null || gesture !== null || box === null) return;
      const { scale, clientX, clientY } = event as GestureEvent;
      show(zoomAround(safari.start, scale / safari.scale, local(box, { x: clientX, y: clientY }), box.pane, box.content), box);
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

/** The zoom bar's buttons: a size down from the bars', with 16px icons. */
const ZOOM_BUTTON = "size-9 [&_[data-icon-root]]:size-4 [&_svg]:size-4";

/** The full screen's stacking, above BB's chrome; its tooltips go one above. */
const VIEWER_LAYER = "z-[2147483000]";
export const VIEWER_TOOLTIP_LAYER = "z-[2147483001]";

/** A round icon control in the viewer's bars, toned for the viewer's background. */
export const ViewerButton = forwardRef<HTMLButtonElement, IconButtonProps & { tone: ViewerTone }>(function ViewerButton({ tone, className, ...props }, ref) {
  return (
    <IconButton
      ref={ref}
      tooltipLayer={VIEWER_TOOLTIP_LAYER}
      className={cn("size-10 rounded-full pointer-coarse:size-11 [&_[data-icon-root]]:size-5 [&_svg]:size-5", TONES[tone].button, className)}
      {...props}
    />
  );
});

/**
 * Fades with the viewer's dismiss drag: `--genui-dismiss` (0…1) is set on
 * the viewer's root while a picture is pulled away, and its bars go first.
 */
const CHROME_FADE = { opacity: "calc(1 - var(--genui-dismiss, 0) * 2)" } as const;
const BACKDROP_FADE = { opacity: "calc(1 - var(--genui-dismiss, 0))" } as const;

/**
 * A zoomable pane filling the viewer: `children` drawn at `content`'s size
 * (its natural size; null until known) and fitted, then zoomed and panned.
 * Zoom buttons float at its foot. A tap on the pane around the content is
 * `onBackdropTap`. The content sits in a track (`track`) the viewer moves as
 * a whole while a swipe pages or closes, with `besides` (the neighbouring
 * pictures) in it.
 */
export function ZoomPane({
  content,
  swipe,
  track,
  besides,
  onBackdropTap,
  tone,
  children,
}: {
  content: Size | null;
  swipe?: SwipeHandlers;
  track?: RefObject<HTMLDivElement | null>;
  besides?: ReactNode;
  onBackdropTap: () => void;
  tone: ViewerTone;
  children: ReactNode;
}) {
  const [pane, setPane] = useState<HTMLDivElement | null>(null);
  const media = useRef<HTMLDivElement>(null);
  const zoom = usePanZoom(pane, {
    measure: () => {
      if (pane === null || content === null) return null;
      const rect = pane.getBoundingClientRect();
      return { left: rect.left, top: rect.top, pane: { width: pane.clientWidth, height: pane.clientHeight }, content };
    },
    draw: (placed) => {
      if (media.current !== null) media.current.style.transform = `translate(${placed.x}px, ${placed.y}px) scale(${placed.scale})`;
    },
    plainWheel: true,
    doubleTap: true,
    swipe,
  });
  const { redraw } = zoom;

  useLayoutEffect(() => {
    // Nothing to place until both are known; a new picture places it afresh.
    if (pane === null || content === null) return;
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
      className={cn("relative min-h-0 flex-1 touch-none select-none overflow-hidden", zoom.zoomed && "cursor-grab active:cursor-grabbing")}
    >
      {/* Taps pass through the track to the pane, so one beside the picture still reaches onBackdropTap. */}
      <div ref={track} data-genui-viewer-track="" className="pointer-events-none absolute inset-0">
        {besides}
        <div
          ref={media}
          data-genui-viewer-media=""
          className="pointer-events-auto absolute left-0 top-0 origin-top-left"
          style={content === null ? { visibility: "hidden" } : { width: content.width, height: content.height }}
        >
          {children}
        </div>
      </div>
      <fieldset
        aria-label="Zoom"
        style={CHROME_FADE}
        className={cn("absolute bottom-3 left-1/2 m-0 flex min-w-0 border-0 -translate-x-1/2 items-center gap-1 rounded-full p-1 backdrop-blur-md", TONES[tone].bar)}
      >
        <ViewerButton tone={tone} label="Zoom out" tooltip="Zoom out (−)" disabled={!zoom.zoomed} onClick={() => zoom.zoomBy(1 / ZOOM_STEP)} className={ZOOM_BUTTON}>
          <Icon name="ZoomOut" aria-hidden />
        </ViewerButton>
        <ViewerButton tone={tone} label="Zoom in" tooltip="Zoom in (+)" onClick={() => zoom.zoomBy(ZOOM_STEP)} className={ZOOM_BUTTON}>
          <Icon name="ZoomIn" aria-hidden />
        </ViewerButton>
        <ViewerButton tone={tone} label="Reset zoom" tooltip="Fit (0)" disabled={!zoom.zoomed} onClick={zoom.reset} className={ZOOM_BUTTON}>
          <Icon name="RotateCcw" aria-hidden />
        </ViewerButton>
      </fieldset>
    </div>
  );
}

export type ViewerTone = "photo" | "page";

/** Photos on near-black; drawings (diagrams) on the page's own background, whose colours they were drawn in. */
const TONES: Record<ViewerTone, { readonly shell: string; readonly backdrop: string; readonly button: string; readonly bar: string; readonly muted: string }> = {
  photo: {
    shell: "text-white",
    backdrop: "bg-black/95 backdrop-blur-md",
    button: "bg-white/10 text-white hover:bg-white/20 focus-visible:ring-white/70",
    bar: "bg-black/40",
    muted: "text-white/70",
  },
  page: {
    shell: "text-foreground",
    backdrop: "bg-background",
    button: "bg-surface-recessed text-foreground hover:bg-state-hover focus-visible:ring-ring",
    bar: "bg-surface-scrim/90 shadow-[0_1px_4px_rgb(0_0_0/0.15)]",
    muted: "text-muted-foreground",
  },
};

const stop = (event: SyntheticEvent) => event.stopPropagation();

/**
 * The full-screen shell: a top bar (`status`, `actions`, close), the pane and
 * an optional footer. Closed by Escape, the close button or a tap on the
 * shell itself; focus stays inside while open and the page under it doesn't
 * scroll. With threads side by side (or stacked) in BB it covers the pane the
 * block is in, and the rest of the window dims and closes it on a tap.
 * Portaled to the body with the plugin's scope attributes so its styles
 * still apply. `onKeyDown` sees keys first and takes one by preventing its
 * default. `root` is its outermost element, where a dismiss drag sets
 * `--genui-dismiss` to fade the backdrop and bars.
 */
export function FullScreen({
  label,
  tone,
  status,
  actions,
  footer,
  root,
  onKeyDown,
  onClose,
  children,
}: {
  label: string;
  tone: ViewerTone;
  status?: ReactNode;
  actions?: ReactNode;
  footer?: ReactNode;
  root?: RefObject<HTMLDivElement | null>;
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
    close.current?.focus();
    const root = document.documentElement;
    const overflow = root.style.overflow;
    root.style.overflow = "hidden";
    if (!reducedMotion()) {
      dialog.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: EASE_OUT_EXPO });
    }
    // A dialog the viewer was opened from hands focus back to its trigger as it closes; keep it here.
    const keep = (event: FocusEvent) => {
      if (event.target instanceof Node && !dialog.current?.contains(event.target)) close.current?.focus();
    };
    document.addEventListener("focusin", keep);
    return () => {
      document.removeEventListener("focusin", keep);
      root.style.overflow = overflow;
    };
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
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "Tab") {
      const focusable = [...(dialog.current?.querySelectorAll<HTMLElement>("button:not(:disabled), a[href], [tabindex='0']") ?? [])];
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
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
      ref={root}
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
      onKeyDown={stop}
      onPointerDown={stop}
      onPointerUp={stop}
      onMouseDown={stop}
    >
      {bounds === null ? null : <div aria-hidden className={cn("fixed inset-0 bg-black/40", VIEWER_LAYER)} style={BACKDROP_FADE} onClick={onClose} />}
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
        className={cn(
          "fixed inset-0 m-0 flex h-auto max-h-none w-auto max-w-none select-none flex-col overflow-hidden overscroll-none border-0 bg-transparent p-0 text-inherit outline-none",
          VIEWER_LAYER,
          TONES[tone].shell,
        )}
        style={bounds === null ? undefined : { ...bounds, right: "auto", bottom: "auto" }}
      >
        {/* Its own layer, so a dismiss drag can fade it while the picture stays solid. */}
        <div aria-hidden data-genui-viewer-backdrop="" className={cn("absolute inset-0 -z-10", TONES[tone].backdrop)} style={BACKDROP_FADE} />
        <div className="flex shrink-0 items-center justify-between gap-3 px-3 pb-2 pt-[max(0.75rem,env(safe-area-inset-top))]" style={CHROME_FADE}>
          <span className={cn("min-w-0 truncate text-xs tabular-nums", TONES[tone].muted)} title={typeof status === "string" ? status : undefined}>{status}</span>
          <span className="flex shrink-0 items-center gap-2">
            {actions}
            <ViewerButton ref={close} tone={tone} label="Close" tooltip="Close (Esc)" onClick={onClose}>
              <Icon name="X" />
            </ViewerButton>
          </span>
        </div>
        {children}
        {footer}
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

/** The space between neighbouring pictures while a swipe pages. */
const PAGE_GAP = 16;
/** How quickly a released picture settles or leaves (Apple's sheet response, s). */
const SETTLE_RESPONSE = 0.3;
/** How much a picture pulled down to close shrinks by the time its backdrop is gone, heading back to the page. */
const DISMISS_SHRINK = 0.2;

interface SwipeState {
  axis: "x" | "y";
  /** Where the drag began, in the raw (not rubber-banded) offset. */
  base: Point;
  /** The track's offset as drawn now: what a new drag or settle starts from. */
  offset: Point;
  /** The pane's size, read once per drag. */
  size: Size;
  stop: (() => void) | null;
}

/**
 * The viewer's swipe while a picture is fitted, following the finger the
 * whole way: sideways the picture and its neighbours move together, down the
 * picture follows the finger while the backdrop and bars fade. Let go, the
 * point the release velocity projects to decides: the next or previous
 * picture, closing, or back to rest, and the picture carries on from the
 * finger's speed. A finger landing on a settling picture catches it.
 */
function usePictureSwipe({
  many,
  track,
  root,
  onPage,
  onDismiss,
}: {
  many: boolean;
  track: RefObject<HTMLDivElement | null>;
  root: RefObject<HTMLDivElement | null>;
  onPage: (by: 1 | -1) => void;
  onDismiss: () => void;
}): { readonly swipe: SwipeHandlers; readonly rest: () => void } {
  const latest = useRef({ many, onPage, onDismiss });
  useLayoutEffect(() => {
    latest.current = { many, onPage, onDismiss };
  });
  const state = useRef<SwipeState>({ axis: "x", base: { x: 0, y: 0 }, offset: { x: 0, y: 0 }, size: { width: 1, height: 1 }, stop: null });

  return useMemo(() => {
    const at = state.current;
    const stopSettle = () => {
      at.stop?.();
      at.stop = null;
    };
    /** Draws the track at `x`, `y`; pulled down, the backdrop and bars fade by how far. */
    const paint = (x: number, y: number) => {
      at.offset = { x, y };
      const element = track.current;
      if (element === null) return;
      const progress = at.axis === "y" ? Math.min(1, Math.max(0, y / (at.size.height / 2))) : 0;
      if (x === 0 && y === 0) element.style.removeProperty("transform");
      else element.style.setProperty("transform", `translate3d(${x}px, ${y}px, 0) scale(${1 - DISMISS_SHRINK * progress})`);
      if (progress > 0) root.current?.style.setProperty("--genui-dismiss", String(progress));
      else root.current?.style.removeProperty("--genui-dismiss");
    };
    /** Neighbours stay out of a dismiss, and the picture may leave its pane on the way down. */
    const dress = (axis: "x" | "y" | null) => {
      const element = track.current;
      if (element === null) return;
      const dismissing = axis === "y";
      for (const neighbour of element.querySelectorAll<HTMLElement>("[data-genui-viewer-neighbour]")) neighbour.toggleAttribute("hidden", dismissing);
      if (dismissing) element.parentElement?.style.setProperty("overflow", "visible");
      else element.parentElement?.style.removeProperty("overflow");
    };
    const rest = () => {
      stopSettle();
      paint(0, 0);
      dress(null);
    };
    const settle = (to: Point, velocity: Point, done: () => void, leaving = false) => {
      stopSettle();
      if (reducedMotion()) {
        done();
        return;
      }
      at.stop = springTo(
        [
          { from: at.offset.x, to: to.x, velocity: velocity.x },
          { from: at.offset.y, to: to.y, velocity: velocity.y },
        ],
        SETTLE_RESPONSE,
        ([x = to.x, y = to.y]) => {
          paint(x, y);
          // A closing picture is gone once it is past the bottom; the spring's soft landing isn't worth waiting for.
          if (leaving && y >= at.size.height) {
            stopSettle();
            done();
          }
        },
        () => {
          at.stop = null;
          done();
        },
      );
    };
    const page = (by: 1 | -1) => {
      // The next picture mounts in a new track (the pane is keyed by its place), at rest where its
      // neighbour was drawn. Only the state resets here, so the old track never flashes back.
      at.stop = null;
      at.offset = { x: 0, y: 0 };
      root.current?.style.removeProperty("--genui-dismiss");
      latest.current.onPage(by);
    };

    const swipe: SwipeHandlers = {
      hold: () => {
        if (at.stop === null) return false;
        // Stopped where it is drawn: a drag carries on from here, a lift settles from here.
        stopSettle();
        return true;
      },
      start: (axis) => {
        const moving = at.stop !== null || at.offset.x !== 0 || at.offset.y !== 0;
        stopSettle();
        // Caught mid-settle, the drag carries on along the axis it was moving.
        if (!moving) at.axis = axis;
        const element = track.current;
        at.size = { width: element?.clientWidth || 1, height: element?.clientHeight || 1 };
        const { x, y } = at.offset;
        at.base =
          at.axis === "x"
            ? { x: latest.current.many ? x : unRubberBand(x, at.size.width), y: 0 }
            : { x, y: y >= 0 ? y : unRubberBand(y, at.size.height) };
        dress(at.axis);
      },
      move: (dx, dy) => {
        if (at.axis === "x") {
          const raw = at.base.x + dx;
          // One picture has no neighbour to page to: it resists.
          paint(latest.current.many ? raw : rubberBand(raw, at.size.width), 0);
        } else {
          const raw = at.base.y + dy;
          paint(at.base.x + dx, raw >= 0 ? raw : rubberBand(raw, at.size.height));
        }
      },
      end: (velocity) => {
        const speed = velocity ?? { x: 0, y: 0 };
        const { offset, size } = at;
        if (at.axis === "x") {
          const width = size.width + PAGE_GAP;
          const landing = offset.x + project(speed.x);
          const by = !latest.current.many || velocity === null ? 0 : landing <= -width / 2 ? 1 : landing >= width / 2 ? -1 : 0;
          settle({ x: -by * width, y: 0 }, { x: speed.x, y: 0 }, by === 0 ? rest : () => page(by));
          return;
        }
        // Projected past a quarter of the pane, it closes; short of it, it comes back.
        if (velocity !== null && offset.y + project(speed.y) > size.height / 4) {
          settle({ x: offset.x, y: size.height * 1.2 }, { x: 0, y: Math.max(speed.y, 0) }, () => latest.current.onDismiss(), true);
        } else {
          settle({ x: 0, y: 0 }, speed, rest);
        }
      },
    };
    return { swipe, rest };
  }, [track, root]);
}

/** A neighbouring picture beside the shown one, fitted like it, which a swipe brings in. */
function Neighbour({ item, side, onSize }: { item: Viewable; side: 1 | -1; onSize: (url: string, image: HTMLImageElement) => void }) {
  return (
    <img
      src={item.url}
      alt=""
      aria-hidden
      draggable={false}
      data-genui-viewer-neighbour=""
      onLoad={(event) => onSize(item.url, event.currentTarget)}
      className="absolute inset-0 size-full object-scale-down"
      style={{ transform: `translateX(calc(${side * 100}% + ${side * PAGE_GAP}px))` }}
    />
  );
}

/**
 * The window events kitchen-sink's image annotator answers. It keeps the same
 * two names in `plugins/kitchen-sink/src/app/image-annotator/bridge.ts`;
 * change both together.
 */
export const ANNOTATE_EVENT = "bb-plugins:annotate-image";
export const ANNOTATE_PROBE_EVENT = "bb-plugins:annotate-image:probe";

/** Whether an annotator is listening: it cancels the probe. */
export function canAnnotate(view: Window = window): boolean {
  return !view.dispatchEvent(new Event(ANNOTATE_PROBE_EVENT, { cancelable: true }));
}

/** Ask the annotator to open a picture. */
export function requestAnnotation(src: string, alt: string, view: Window = window): void {
  view.dispatchEvent(new CustomEvent(ANNOTATE_EVENT, { cancelable: true, detail: { src, alt } }));
}

/** The viewer's own actions on the picture shown: annotate it, open its file. */
function PictureActions({ item, onClose }: { item: Viewable; onClose: () => void }) {
  const { openFile } = useUiRuntime();
  const path = item.path;
  // Asked once per viewer: kitchen-sink's annotator answers while it is enabled.
  const [annotatable] = useState(canAnnotate);
  return (
    <>
      {annotatable ? (
        <WithTooltip tip="Annotate and send to the thread" layer={VIEWER_TOOLTIP_LAYER}>
          <Button
            type="button"
            variant="ghost"
            className={cn("h-10 gap-1.5 rounded-full px-3.5 text-sm font-medium pointer-coarse:h-11 [&_svg]:size-4", TONES.photo.button)}
            onClick={() => {
              const { url, alt } = item;
              onClose();
              // After the viewer has gone, so its focus trap doesn't pull focus back from the annotator.
              requestAnimationFrame(() => requestAnnotation(url, alt));
            }}
          >
            <Icon name="Edit" />
            Annotate
          </Button>
        </WithTooltip>
      ) : null}
      {path === undefined || openFile === null ? null : (
        <ViewerButton
          tone="photo"
          label={`Open ${path}`}
          onClick={async () => {
            if (await openFile(path)) onClose();
            else toast.error(`Couldn't open ${path}`);
          }}
        >
          <Icon name="FileText" />
        </ViewerButton>
      )}
    </>
  );
}

/** The caption (or alt) and credit under a picture; it fades with the bars while the picture is pulled away. */
function Caption({ text, credit }: { text: string | null; credit: ReactNode }) {
  if (text === null && credit === undefined) return null;
  return (
    <div className="mx-auto flex w-full max-w-2xl shrink-0 flex-col gap-1 px-4 pb-[max(1rem,env(safe-area-inset-bottom))] pt-2 text-center" style={CHROME_FADE}>
      {text === null ? null : <p className="m-0 select-text text-sm leading-5 text-white/90">{text}</p>}
      {credit}
    </div>
  );
}

/**
 * Pictures full screen: the picture fitted, zoomed and panned, its caption
 * (or alt) and credit under it, previous and next by buttons, arrow keys or
 * a swipe while fitted; a swipe down or a tap beside the picture closes it.
 * The neighbours load with it, so a swipe brings them in already drawn.
 */
export function ImageViewer({
  items,
  index,
  onIndex,
  onClose,
}: {
  items: readonly Viewable[];
  index: number;
  onIndex: (index: number) => void;
  onClose: () => void;
}) {
  const item = items[Math.min(index, items.length - 1)]!;
  const many = items.length > 1;
  const step = (by: number) => onIndex((index + by + items.length) % items.length);
  // Natural sizes by URL: a neighbour's, known before it is paged to, places it at once.
  const [sizes, setSizes] = useState<ReadonlyMap<string, Size>>(() => new Map());
  const remember = useCallback((url: string, image: HTMLImageElement) => {
    const { naturalWidth, naturalHeight } = image;
    // An SVG without width/height has no size of its own: draw it as large as the screen.
    const natural = naturalWidth > 0 && naturalHeight > 0 ? { width: naturalWidth, height: naturalHeight } : { width: innerWidth, height: innerHeight };
    setSizes((before) => (before.has(url) ? before : new Map(before).set(url, natural)));
  }, []);
  const size = sizes.get(item.url) ?? null;
  const track = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const { swipe, rest } = usePictureSwipe({ many, track, root, onPage: step, onDismiss: onClose });
  // Leaving stops any settle.
  useEffect(() => rest, [rest]);
  // A key or a button pages at once: whatever a swipe left moving stops first.
  const go = (by: number) => {
    rest();
    step(by);
  };
  const previous = many ? items[(index - 1 + items.length) % items.length]! : null;
  const next = many ? items[(index + 1) % items.length]! : null;
  const text = item.caption ?? (item.alt || null);
  const button = "absolute top-1/2 z-10 -translate-y-1/2 max-sm:hidden";

  return (
    <FullScreen
      label={text ?? "Picture"}
      tone="photo"
      status={many ? `${index + 1} / ${items.length}` : null}
      root={root}
      actions={<PictureActions item={item} onClose={onClose} />}
      onClose={onClose}
      onKeyDown={(event) => {
        if (many && (event.key === "ArrowRight" || event.key === "ArrowLeft")) {
          event.preventDefault();
          go(event.key === "ArrowRight" ? 1 : -1);
        }
      }}
      footer={<Caption text={text} credit={item.credit} />}
    >
      <div className="relative flex min-h-0 flex-1">
        <ZoomPane
          // By entry, not picture: paging between two entries of the same picture still mounts a fresh pane, and
          // an entry keeps its pane (and zoom) while others load in before it.
          key={item.id === undefined ? `${index} ${item.url}` : `id ${item.id}`}
          content={size}
          tone="photo"
          onBackdropTap={onClose}
          swipe={swipe}
          track={track}
          besides={
            previous === null || next === null ? null : (
              <>
                <Neighbour key={`previous ${previous.url}`} item={previous} side={-1} onSize={remember} />
                <Neighbour key={`next ${next.url}`} item={next} side={1} onSize={remember} />
              </>
            )
          }
        >
          <img
            src={item.url}
            alt={item.alt}
            draggable={false}
            onLoad={(event) => remember(item.url, event.currentTarget)}
            className="block size-full max-w-none rounded-sm"
          />
        </ZoomPane>
        {many ? (
          <>
            <ViewerButton tone="photo" label="Previous picture" onClick={() => go(-1)} className={cn(button, "left-3")} style={CHROME_FADE}>
              <Icon name="ChevronLeft" />
            </ViewerButton>
            <ViewerButton tone="photo" label="Next picture" onClick={() => go(1)} className={cn(button, "right-3")} style={CHROME_FADE}>
              <Icon name="ChevronRight" />
            </ViewerButton>
          </>
        ) : null}
      </div>
    </FullScreen>
  );
}

/** Keyed by original URL. Navigating or closing drops any late result.
 * Keep bb's loading lightbox empty until the original is available so
 * Annotate can never pick up the inline thumbnail.
 */
function OriginalPhoto({ src, children, dismiss }: {
  src: string;
  children: (url: string | null) => ReactNode;
  dismiss: () => void;
}) {
  const { loadImage } = useUiRuntime();
  const [url, setUrl] = useState(() => {
    const cached = loadImage?.peek(src, "viewer-original");
    return cached?.ok ? cached.url : null;
  });
  const close = useRef(dismiss);
  useLayoutEffect(() => { close.current = dismiss; });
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
    return () => { live = false; };
  }, [src, loadImage, url]);
  return children(url);
}

/**
 * A component's pictures in the viewer. `open(index, opener)` shows one;
 * closing gives focus back to the opener, then calls `onClose`. The entry
 * shown is kept by its `id` (else by URL and place), so pictures that finish
 * loading meanwhile don't move it or reset its zoom, and repeats of one
 * picture are still separate pages.
 */
export function useViewer(items: readonly Viewable[], onClose?: () => void) {
  const [host, setHost] = useState(false);
  const [shown, setShown] = useState<Shown | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const index = shown === null ? -1 : findShown(items, shown);
  const show = (at: number) => {
    const item = items[at];
    setShown(item === undefined ? null : { id: item.id, url: item.url, at });
  };
  const select = (at: number, from: HTMLElement | null, lightbox: boolean) => {
    opener.current = from;
    setHost(lightbox);
    show(at);
  };
  const close = () => {
    flushSync(() => setShown(null));
    opener.current?.focus({ preventScroll: true });
    onClose?.();
  };
  const current = items[index];
  const render = (url: string | null) => {
    if (!current) return null;
    if (!host && url !== null) {
      const pictures = current.url === url ? items : items.map((item, at) => at === index ? { ...item, url } : item);
      return <ImageViewer items={pictures} index={index} onIndex={show} onClose={close} />;
    }
    return (
      <ImageLightbox
        isOpen
        imageSrc={url}
        imageAlt={current.alt || current.caption || `Image ${index + 1}`}
        title={current.caption || current.alt || "Image preview"}
        hasMultipleImages={items.length > 1}
        navigationStatus={`${index + 1} / ${items.length}`}
        previousDisabled={index === 0}
        nextDisabled={index === items.length - 1}
        onPrevious={() => show(index - 1)}
        onNext={() => show(index + 1)}
        onClose={close}
      />
    );
  };
  return {
    // Keep GenUI's swipe, file and attribution controls for explicit expansion.
    open: (at: number, from: HTMLElement | null) => select(at, from, false),
    preview: (at: number, from: HTMLElement | null) => select(at, from, true),
    viewer: current?.originalUrl ? (
      <OriginalPhoto key={current.originalUrl} src={current.originalUrl} dismiss={close}>{render}</OriginalPhoto>
    ) : render(current?.url ?? null),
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
  const { preview: open, viewer } = useViewer(items);
  const latest = useRef({ items, open });
  useLayoutEffect(() => {
    latest.current = { items, open };
  });
  const group = useMemo<Group>(
    () => ({
      show: (order, picture) =>
        setPictures((previous) => {
          const before = previous.get(order);
          if (picture === null ? before === undefined : before?.url === picture.url && before.alt === picture.alt && before.caption === picture.caption) {
            return previous;
          }
          const next = new Map(previous);
          if (picture === null) next.delete(order);
          else next.set(order, picture);
          return next;
        }),
      open: (order, opener) => latest.current.open(latest.current.items.findIndex((item) => item.id === order), opener),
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

/** Registers a picture (null while it can't be shown) with the ViewerGroup around it; returns what opens it there. */
export function useGroupPicture(order: number, picture: Viewable | null): (opener: HTMLElement) => void {
  const group = useContext(GroupContext);
  if (group === null) throw new Error("useGroupPicture needs a ViewerGroup around it");
  const { url, alt, caption } = picture ?? {};
  useEffect(() => {
    group.show(order, url === undefined ? null : { id: order, url, alt: alt ?? "", caption: caption ?? null });
    return () => group.show(order, null);
  }, [group, order, url, alt, caption]);
  return (opener) => {
    if (url !== undefined) group.open(order, opener);
  };
}

/** The open affordance on a picture that already does something when pressed (pins, a selection): an expand button at its corner. */
export function ExpandButton({ label, onOpen, className }: { label: string; onOpen: (opener: HTMLButtonElement) => void; className?: string }) {
  return (
    <IconButton
      label={label}
      onClick={(event) => {
        event.stopPropagation();
        onOpen(event.currentTarget);
      }}
      className={cn(
        "absolute z-10 size-7 cursor-pointer rounded-full bg-background/80 text-foreground shadow-sm backdrop-blur-sm hover:bg-background hover:text-foreground max-md:size-11 pointer-coarse:size-11",
        className,
      )}
    >
      <Icon name="Maximize2" aria-hidden className="size-3.5" />
    </IconButton>
  );
}
