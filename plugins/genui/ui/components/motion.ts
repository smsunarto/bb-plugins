// Entrance motion in the spirit of ChatGPT's generated UI: text fades in,
// rows and grid items rise in with a short stagger, charts draw, container
// heights glide. Every entrance plays once, when its element first mounts:
// nodes keep their React keys across re-evaluations, so state changes never
// replay it. Web Animations, not CSS classes, so no stylesheet is needed and
// nothing is left applied after the animation ends. All of it holds still
// when the system asks for reduced motion or the plugin's Animations setting
// is off (reducedMotion, useMotionScope).
import { createContext, useContext, useLayoutEffect, useRef, type RefObject } from "react";
import { useSettings } from "@get-bb/plugin-sdk/app";
import type { MOTION_SETTINGS } from "../../server";

/** Exponential ease-out: fast start, long soft landing. */
export const EASE_OUT_EXPO = "cubic-bezier(0.16, 1, 0.3, 1)";

export interface Entrance {
  readonly keyframes: Keyframe[];
  readonly duration: number;
  readonly delay?: number;
  /** Delay by the element's place among the elements mounting in the same frame. */
  readonly stagger?: boolean;
}

/** Text and other prose. Entrances stay under 250 ms: UI motion longer than that reads as waiting. */
export const FADE: Entrance = { keyframes: [{ opacity: 0 }, { opacity: 1 }], duration: 240 };

/** New table rows, grid items and list items. */
export const RISE: Entrance = {
  keyframes: [
    { opacity: 0, transform: "translateY(6px)" },
    { opacity: 1, transform: "none" },
  ],
  duration: 240,
  stagger: true,
};

/** Charts and other drawn data. */
export const CHART_DRAW_MS = 1800;

/** Horizontal bars and reveal masks grow from the left on mount. */
export const GROW_X: Entrance = {
  keyframes: [{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
  duration: CHART_DRAW_MS,
};

const STAGGER_MS = 30;
/** Items after this many start together, so a long table never trickles in (the last lands by 420 ms). */
const STAGGER_STEPS = 6;

let staggerIndex = 0;

function staggerDelay(): number {
  if (staggerIndex === 0) requestAnimationFrame(() => (staggerIndex = 0));
  return Math.min(staggerIndex++, STAGGER_STEPS) * STAGGER_MS;
}

/** Live: follows the OS setting without a reload. */
const SYSTEM_REDUCED_MOTION = matchMedia("(prefers-reduced-motion: reduce)");

const ANIMATIONS: keyof typeof MOTION_SETTINGS = "animations";
/**
 * The Animations setting turned off, as a block last read it. Kept in
 * localStorage too: BB answers useSettings after the first blocks of a fresh
 * page have mounted, and they would play the entrances the user turned off.
 */
const ANIMATIONS_OFF_STORAGE = "bb.genui.animationsOff";
let animationsOff = readAnimationsOff();

function readAnimationsOff(): boolean {
  try {
    return localStorage.getItem(ANIMATIONS_OFF_STORAGE) !== null;
  } catch {
    return false;
  }
}

function rememberAnimationsOff(off: boolean): void {
  if (off === animationsOff) return;
  animationsOff = off;
  try {
    if (off) localStorage.setItem(ANIMATIONS_OFF_STORAGE, "1");
    else localStorage.removeItem(ANIMATIONS_OFF_STORAGE);
  } catch {
    // Storage unavailable: a fresh page moves until BB answers.
  }
}

/**
 * Whether to hold still: the system asks for reduced motion, or the plugin's
 * Animations setting is off. Read at the moment of moving, so both apply
 * without a reload.
 */
export function reducedMotion(): boolean {
  return animationsOff || SYSTEM_REDUCED_MOTION.matches;
}

/**
 * The Animations setting turned off; the caller re-renders when it changes,
 * for motion that is already running (a 3D frame loop).
 */
export function useAnimationsOff(): boolean {
  const { values } = useSettings();
  // During render, before what mounts with the caller runs its entrances.
  if (values !== undefined) rememberAnimationsOff(values[ANIMATIONS] === false);
  return animationsOff;
}

const STILL = { "data-genui-motion": "off" } as const;
const MOVING = {} as const;

/**
 * The attributes for the outer element of what the plugin mounts (a block's
 * frame, a placeholder, a portal). With the Animations setting off that is
 * `data-genui-motion="off"`, under which app.css stops every CSS transition
 * and animation; the Web Animations here and the smooth scrolls elsewhere
 * check reducedMotion().
 */
export function useMotionScope(): { readonly "data-genui-motion"?: "off" } {
  return useAnimationsOff() ? STILL : MOVING;
}

/** Zeron's streaming fade (crates/veil): seed for the gap between appends, and its clamps. */
const STREAM_GAP_SEED_MS = 160;
const STREAM_GAP_MAX_MS = 1000;
const STREAM_FADE_MIN_MS = 120;
const STREAM_FADE_MAX_MS = 400;

/**
 * How a block's source is arriving. While it streams, what mounts only fades,
 * for three times the average gap between appends (120–400 ms): a fast
 * stream settles fast, and nothing moves, so the reply never shifts under
 * the reader. Mutated in place (never a new object) so consumers don't
 * re-render per chunk; `fadeMs` is null once the source is complete.
 */
export interface StreamCadence {
  fadeMs: number | null;
  /** Average gap between appends, ms (an EMA, 0.7 old + 0.3 new). */
  gapMs: number;
  lastAt: number | null;
}

export function newStreamCadence(): StreamCadence {
  return { fadeMs: null, gapMs: STREAM_GAP_SEED_MS, lastAt: null };
}

/** Records one append (or the end of the stream) at `now`. */
export function trackStream(cadence: StreamCadence, streaming: boolean, now: number): void {
  if (!streaming) {
    cadence.fadeMs = null;
    cadence.lastAt = null;
    return;
  }
  if (cadence.lastAt !== null) {
    cadence.gapMs = 0.7 * cadence.gapMs + 0.3 * Math.min(now - cadence.lastAt, STREAM_GAP_MAX_MS);
  }
  cadence.lastAt = now;
  cadence.fadeMs = Math.min(STREAM_FADE_MAX_MS, Math.max(STREAM_FADE_MIN_MS, cadence.gapMs * 3));
}

/**
 * Until when (a `performance.now()` time) entrances stay still in a block,
 * and the block's stream cadence. BB's timeline unmounts rows that scroll out
 * of view and remounts them on the way back; a block that already played its
 * entrance in this page sets `quietUntil` just past its remount, so
 * scrolling never replays it.
 */
export const EntranceContext = createContext<{ readonly quietUntil: number; readonly stream: StreamCadence }>({
  quietUntil: 0,
  stream: newStreamCadence(),
});

/**
 * Plays `entrance` on the returned ref's element when it mounts, and never
 * again; while the block streams, an opacity-only fade at the stream's pace.
 */
export function useEntrance<T extends Element>(entrance: Entrance): RefObject<T | null> {
  const ref = useRef<T>(null);
  const context = useContext(EntranceContext);
  // What the element mounted with: a later render must not replay the entrance.
  const mounted = useRef({ entrance, ...context });
  useLayoutEffect(() => {
    const { entrance, quietUntil, stream } = mounted.current;
    const element = ref.current;
    if (element === null || reducedMotion() || performance.now() < quietUntil) return;
    const streamed = stream.fadeMs;
    const animation =
      streamed === null
        ? element.animate(entrance.keyframes, {
            duration: entrance.duration,
            delay: (entrance.delay ?? 0) + (entrance.stagger ? staggerDelay() : 0),
            easing: EASE_OUT_EXPO,
            fill: "backwards",
          })
        : element.animate(FADE.keyframes, { duration: streamed, easing: EASE_OUT_EXPO, fill: "backwards" });
    return () => animation.cancel();
  }, []);
  return ref;
}

/** A height change this soon after input inside its interaction scope may animate. */
const INPUT_WINDOW_MS = 1000;

/* workaround:genui/show-all-at-end begin */
/** Bubbled from inside a `useSmoothHeight` box: the change that follows snaps, whatever the user just pressed. */
export const SNAP_HEIGHT = "genui:snap-height";
/* workaround:genui/show-all-at-end end */

/** Height keyframes may end at `auto` only where keywords interpolate. */
const SMOOTH_HEIGHT = CSS.supports("interpolate-size", "allow-keywords");

/** The class the outer element of `useSmoothHeight` needs. */
export const SMOOTH_HEIGHT_CLASS = "[interpolate-size:allow-keywords]";

/**
 * Glides `outer`'s height when `inner` (its content) grows or shrinks because
 * of something the user did (opening a detail, switching a tab). Changes
 * nobody asked for (a file or image arriving, a remount while scrolling, a
 * reply streaming in) snap: a box that glides on its own keeps moving the
 * conversation under the reader for its whole duration. The animation ends at
 * `height: auto`, so the box keeps following its content afterwards.
 */
export function useSmoothHeight<O extends HTMLElement, I extends HTMLElement>(interactionScope?: RefObject<HTMLElement | null>): {
  outer: RefObject<O | null>;
  inner: RefObject<I | null>;
} {
  const outer = useRef<O>(null);
  const inner = useRef<I>(null);
  useLayoutEffect(() => {
    const box = outer.current;
    const content = inner.current;
    if (!SMOOTH_HEIGHT || box === null || content === null) return;
    const scope = interactionScope?.current ?? box;
    let lastInput = Number.NEGATIVE_INFINITY;
    const onInput = () => { lastInput = performance.now(); };
    scope.addEventListener("pointerdown", onInput, true);
    scope.addEventListener("keydown", onInput, true);
    /* workaround:genui/show-all-at-end begin */
    const onSnap = () => { lastInput = Number.NEGATIVE_INFINITY; };
    box.addEventListener(SNAP_HEIGHT, onSnap);
    /* workaround:genui/show-all-at-end end */
    let last: number | null = null;
    let animation: Animation | null = null;
    const observer = new ResizeObserver(([entry]) => {
      if (entry === undefined) return;
      const next = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
      const previous = last;
      last = next;
      if (previous === null) return;
      const delta = next - previous;
      if (delta === 0 || reducedMotion() || performance.now() - lastInput > INPUT_WINDOW_MS) {
        animation?.cancel();
        animation = null;
        return;
      }
      // Mid-glide the box shows the animated height; otherwise it already has the new one.
      const height = box.getBoundingClientRect().height;
      const from = animation?.playState === "running" ? height : height - delta;
      animation?.cancel();
      // Clip only the axis that moves: a ring or shadow drawn outside a
      // control at the box's side edge stays whole while the box glides.
      animation = box.animate(
        [
          { height: `${from}px`, overflowY: "clip" },
          { height: "auto", overflowY: "clip" },
        ],
        { duration: 420, easing: EASE_OUT_EXPO },
      );
    });
    observer.observe(content, { box: "border-box" });
    return () => {
      scope.removeEventListener("pointerdown", onInput, true);
      scope.removeEventListener("keydown", onInput, true);
      /* workaround:genui/show-all-at-end begin */
      box.removeEventListener(SNAP_HEIGHT, onSnap);
      /* workaround:genui/show-all-at-end end */
      observer.disconnect();
      animation?.cancel();
    };
  }, [interactionScope]);
  return { outer, inner };
}

/** One axis a spring moves: from where it is drawn now, at the finger's velocity (units per second), to `to`. */
export interface SpringAxis {
  readonly from: number;
  readonly to: number;
  readonly velocity: number;
}

/**
 * A critically damped spring (Apple's damping ratio 1: no overshoot) at `t`
 * seconds. `response` is Apple's: roughly how long it takes to get there, in
 * seconds. Closed form, so a dropped frame doesn't change the path.
 */
export function springAt(axis: SpringAxis, response: number, t: number): { readonly value: number; readonly velocity: number } {
  const omega = (2 * Math.PI) / response;
  const c1 = axis.from - axis.to;
  const c2 = axis.velocity + omega * c1;
  const decay = Math.exp(-omega * t);
  return { value: axis.to + (c1 + c2 * t) * decay, velocity: (c2 - omega * (c1 + c2 * t)) * decay };
}

/** Close enough to rest: half a pixel away and slower than this per second. */
const REST_DISTANCE = 0.5;
const REST_SPEED = 20;

/**
 * Moves every axis on its own spring (X and Y apart, so one fast axis doesn't
 * drag the other), drawing each frame with `onFrame` until all rest, then
 * `onDone`. Returns what stops it where it is: a finger catching the motion
 * starts from what is drawn, never from the target.
 */
export function springTo(axes: readonly SpringAxis[], response: number, onFrame: (values: number[]) => void, onDone?: () => void): () => void {
  const start = performance.now();
  let stopped = false;
  let frame = requestAnimationFrame(function tick(now) {
    const t = Math.max(0, now - start) / 1000;
    const states = axes.map((axis) => springAt(axis, response, t));
    const resting = states.every((state, index) => Math.abs(state.value - axes[index]!.to) < REST_DISTANCE && Math.abs(state.velocity) < REST_SPEED);
    onFrame(resting ? axes.map((axis) => axis.to) : states.map((state) => state.value));
    // onFrame may have stopped it.
    if (stopped) return;
    if (resting) onDone?.();
    else frame = requestAnimationFrame(tick);
  });
  return () => {
    stopped = true;
    cancelAnimationFrame(frame);
  };
}
