import { useLayoutEffect, useRef } from "react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { ScopeChip, splitTitleScope } from "@bb-plugins/ui/scope-chip";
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

const isCut = (element: Element) => element.scrollWidth > element.clientWidth + 1;

/** Whether the scope chip before a title's text ends in "…". */
function isScopeCut(label: HTMLElement) {
  const scope = label.previousElementSibling?.querySelector('[data-slot="single-line"]');
  return scope ? isCut(scope) : false;
}

// One observer for every label. It runs after layout, reads each label once,
// then writes only the flags that changed, so a list mounting a thousand rows
// never forces a layout per row.
let overflowObserver: ResizeObserver | null = null;
function observeOverflow(element: HTMLElement) {
  overflowObserver ??= new ResizeObserver((entries) => {
    const measured = entries.map((entry) => {
      const target = entry.target as HTMLElement;
      const fades = isCut(target);
      const { fullText } = target.dataset;
      return {
        target,
        overflowing: String(fades),
        tooltip:
          fades || (fullText !== undefined && isScopeCut(target))
            ? (fullText ?? target.textContent ?? "")
            : null,
      };
    });
    for (const { target, overflowing, tooltip } of measured) {
      if (target.dataset.overflowing !== overflowing) target.dataset.overflowing = overflowing;
      const owner = tooltipTarget(target);
      if (tooltip !== null) {
        if (owner.title !== tooltip) owner.title = tooltip;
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

export function FadingText({
  text,
  fullText,
  className,
}: {
  text: string;
  /** What the tooltip says, when `text` is only the end of it. */
  fullText?: string;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  // Re-observing on a text change queues a fresh measurement: a longer title
  // can overflow without changing the label's box.
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    return observeOverflow(element);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- see above: a text change re-observes.
  }, [text, fullText]);
  return (
    <span ref={ref} data-full-text={fullText} className={cn("gtd-fading-text", className)}>
      {text}
    </span>
  );
}

/** A thread's title on a row: its leading `[Scope]` as a chip, then the rest. */
export function ThreadTitleText({ title }: { title: string }) {
  const scoped = splitTitleScope(title);
  if (scoped === null) return <FadingText text={title} />;
  // The text takes all the room the chip leaves, so its box changes, and is
  // measured again, whenever the chip's does.
  return (
    <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
      <ScopeChip scope={scoped.scope} />
      <FadingText text={scoped.rest} fullText={title} className="flex-1" />
    </span>
  );
}

export function HostLead({ host }: { host: PluginSidebarThread["host"] }) {
  const remote = useRemoteMachine(host);
  if (!remote || !host) return null;
  return (
    <span className="gtd-host-lead" aria-label={`On ${host.name}`}>
      <MachineGlobe machine={host} />
    </span>
  );
}
