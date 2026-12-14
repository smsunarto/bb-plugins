import { useLayoutEffect, useRef } from "react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { cn } from "@bb-plugins/ui/utils";
import { MachineGlobe } from "./machine-globe";
import { useRemoteMachine } from "./machine-appearance";

// The row link covers its title. Put the tooltip on the actual hover target.
function tooltipTarget(label: HTMLElement) {
  return (
    label
      .closest("[data-sidebar-rename-row]")
      ?.querySelector<HTMLAnchorElement>("a[data-sidebar-thread-id]") ?? label
  );
}

// One observer for every label. It runs after layout, reads each label once,
// then writes only the flags that changed, so a list mounting a thousand rows
// never forces a layout per row.
let overflowObserver: ResizeObserver | null = null;
function observeOverflow(element: HTMLElement) {
  overflowObserver ??= new ResizeObserver((entries) => {
    const measured = entries.map(({ target }) => ({
      target: target as HTMLElement,
      overflowing: String(target.scrollWidth > target.clientWidth + 1),
    }));
    for (const { target, overflowing } of measured) {
      if (target.dataset.overflowing !== overflowing) target.dataset.overflowing = overflowing;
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
    tooltipTarget(element).removeAttribute("title");
  };
}

export function FadingText({ text, className }: { text: string; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  // Re-observing on a text change queues a fresh measurement: a longer title
  // can overflow without changing the label's box.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    return observeOverflow(element);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- see above: a text change re-observes.
  }, [text]);
  return (
    <span ref={ref} className={cn("gtd-fading-text", className)}>
      {text}
    </span>
  );
}

export function HostLead({
  host,
  isCaptain,
}: {
  host: PluginSidebarThread["host"];
  isCaptain: boolean;
}) {
  const remote = useRemoteMachine(host);
  if (isCaptain || !remote || !host) return null;
  return (
    <span className="gtd-host-lead" aria-label={`On ${host.name}`}>
      <MachineGlobe machine={host} />
    </span>
  );
}
