import { cn } from "@bb-plugins/ui/utils";
import { useLayoutEffect, useRef } from "react";
import { fill } from "../shared/format.ts";
import { busiest, staleness } from "./format.ts";
import type { FooterWords } from "./footer-words.ts";
import type { Store } from "./store.ts";
import { useView } from "./use-store.ts";

export const FOOTER_ICON = "machines/busiest";

/** The inside of a meter in the 16-unit icon, from its floor up. */
const FLOOR = 13.5;
const HEIGHT = 11;

function Meter({ x, share, isShort }: { x: number; share: number | null; isShort: boolean }) {
  // A machine at rest still shows a floor, so the icon reads as two meters.
  const height = share === null ? 0 : Math.max(1, share * HEIGHT);
  return (
    <g className={isShort ? "text-warning" : undefined} fill="currentColor">
      <rect x={x} y={FLOOR - HEIGHT} width="4.5" height={HEIGHT} rx="1.25" opacity="0.25" />
      <rect x={x} y={FLOOR - height} width="4.5" height={height} rx={Math.min(1.25, height / 2)} />
    </g>
  );
}

/**
 * bb's footer draws an item as one square icon, so the numbers are the icon:
 * CPU on the left, memory on the right, of the busiest machine. bb sizes and
 * places it like any other, at every width. The root names the plugin because
 * bb scopes a plugin's styles to it, and an icon has no plugin root around it.
 */
export function createFooterIcon(store: Store, words: FooterWords) {
  return function FooterIcon({ className }: { className?: string }) {
    const view = useView(store);
    const machine = view.machines && busiest(view.machines);
    const reading = machine?.reading;
    const pressure = machine?.pressure ?? null;
    const isLoading = !view.machines && !view.failed;
    const isOld = !machine || staleness(machine, view.now) !== null;
    const ref = useRef<HTMLSpanElement>(null);
    useLayoutEffect(() => words.lend(ref.current!), []);
    return (
      <span
        ref={ref}
        data-bb-plugin="machines"
        data-machines-footer={isLoading ? "loading" : (pressure ?? "calm")}
        className={cn("flex size-full items-center justify-center", className)}
      >
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className={cn(
            "size-full",
            isLoading && "animate-pulse",
            !isLoading && isOld && "opacity-50",
          )}
        >
          <Meter x={2.5} share={reading?.cpu ?? null} isShort={pressure === "cpu"} />
          <Meter
            x={9}
            share={reading?.memory ? fill(reading.memory) : null}
            isShort={pressure === "memory" || pressure === "swap"}
          />
        </svg>
      </span>
    );
  };
}
