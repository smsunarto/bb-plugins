import { useCallback } from "react";

// A loop that no one can see still costs a frame on every screen refresh. bb's ActivityMotion
// (get-bb/bb packages/shared-ui, #9223 and #10394) pauses off screen and inside a closed (inert)
// drawer, and steps its pulse. This does the same for the kit's loops with their own Tailwind
// classes, since bb before 0.52 has no motion classes.

const OFFSCREEN_ATTRIBUTE = "data-motion-offscreen";
const PAUSE_CLASS =
  "motion-reduce:animate-none [&:is([data-motion-offscreen],[inert]_*)]:[animation-play-state:paused]";
const MOTION_CLASS = {
  /** Put it on an HTML element: a turning `<svg>` repaints on the main thread. */
  spin: `animate-spin ${PAUSE_CLASS}`,
  /** Six opacity steps, so the compositor draws a few frames per cycle instead of every refresh. */
  pulse: `animate-pulse [animation-timing-function:steps(6,jump-none)] ${PAUSE_CLASS}`,
};

let observer: IntersectionObserver | undefined;

function pauseOffscreen(element: Element): () => void {
  if (typeof IntersectionObserver === "undefined") return () => {};
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      entry.target.toggleAttribute(OFFSCREEN_ATTRIBUTE, !entry.isIntersecting);
    }
  });
  const shared = observer;
  shared.observe(element);
  return () => {
    shared.unobserve(element);
    element.removeAttribute(OFFSCREEN_ATTRIBUTE);
  };
}

/** The class and ref of a looping activity cue; both do nothing while `active` is false. */
export function useActivityMotion(motion: keyof typeof MOTION_CLASS, active = true) {
  const ref = useCallback(
    (element: Element | null) => (active && element ? pauseOffscreen(element) : undefined),
    [active],
  );
  return { ref, className: active ? MOTION_CLASS[motion] : undefined };
}
