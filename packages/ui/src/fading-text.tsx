import { useLayoutEffect, useRef } from "react";
import "./sidebar-list.css";
import { styles } from "./sidebar-list-styles";
import { cn } from "./utils";

// A row's link covers its label, so the tooltip goes on what the pointer is over.
function tooltipTarget(label: HTMLElement) {
  return (
    label.closest("[data-sidebar-row]")?.querySelector<HTMLElement>("[data-sidebar-stop]") ?? label
  );
}

// One observer for every label. It runs after layout, reads each label once,
// then writes only the flags that changed, so a list mounting a thousand rows
// never forces a layout per row.
let overflowObserver: ResizeObserver | null = null;
function observeOverflow(element: HTMLElement) {
  // jsdom has none; the label then keeps its plain clip.
  if (typeof ResizeObserver === "undefined") return;
  overflowObserver ??= new ResizeObserver((entries) => {
    const measured = entries.map(({ target }) => ({
      target: target as HTMLElement,
      overflowing: String(target.scrollWidth > target.clientWidth + 1),
    }));
    for (const { target, overflowing } of measured) {
      if (target.dataset.overflowing !== overflowing) target.dataset.overflowing = overflowing;
      if (target.hasAttribute("data-titled")) continue;
      const owner = tooltipTarget(target);
      if (overflowing === "true") {
        if (owner.title !== target.textContent) owner.title = target.textContent ?? "";
      } else if (owner.hasAttribute("title")) {
        owner.removeAttribute("title");
      }
    }
  });
  overflowObserver.observe(element);
  return () => {
    overflowObserver?.unobserve(element);
    if (!element.hasAttribute("data-titled")) tooltipTarget(element).removeAttribute("title");
  };
}

/**
 * One line that fades out where it is cut, with its full text as the tooltip.
 * `titled`: its row has a tooltip of its own, which stays.
 */
export function FadingText({
  text,
  className,
  titled = false,
}: {
  text: string;
  className?: string;
  titled?: boolean;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  // Re-observing on a text change queues a fresh measurement: a longer label
  // can overflow without changing the label's box.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    return observeOverflow(element);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- see above: a change re-observes.
  }, [text, titled]);
  return (
    <span
      ref={ref}
      data-titled={titled ? "" : undefined}
      className={cn(styles["fading-text"], className)}
    >
      {text}
    </span>
  );
}
