import { useCallback } from "react";

// A loop that no one can see still costs a frame on every screen refresh. bb's ActivityMotion
// (get-bb/bb packages/shared-ui, #9223, #10394 and #10555) stops off screen and inside a closed
// (inert) drawer, and steps its spin and pulse. This does the same for the kit's loops with their
// own classes, since bb before 0.52 has no motion classes.

const OFFSCREEN_ATTRIBUTE = "data-motion-offscreen";
/** Six opacity steps, so the compositor draws a few frames per cycle instead of every refresh. */
const PULSE_CLASS =
  "animate-pulse [animation-timing-function:steps(6,jump-none)] motion-reduce:animate-none [&:is([data-motion-offscreen],[inert]_*)]:[animation-play-state:paused]";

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

/** The class and ref of a pulsing activity cue; both do nothing while `active` is false. */
export function useActivityPulse(active = true) {
  const ref = useCallback(
    (element: Element | null) => (active && element ? pauseOffscreen(element) : undefined),
    [active],
  );
  return { ref, className: active ? PULSE_CLASS : undefined };
}

/** Every spinner counts its steps from the same moment, so ten of them draw one frame, not ten. */
function startInStep(event: Event): void {
  for (const animation of (event.currentTarget as Element).getAnimations()) animation.startTime = 0;
}

/** A ref for the element that turns, which its class stops while it is marked off screen. */
export function spinInStep(element: Element | null) {
  element?.addEventListener("animationstart", startInStep);
  return element ? pauseOffscreen(element) : undefined;
}
