import { Badge } from "@bb-plugins/ui/badge";
import { Icon } from "@bb-plugins/ui/icon";
import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ResetStore } from "./reset-store.ts";

/**
 * bb's icon for the footer item. It is a plain glyph wherever bb draws the item
 * as an icon, such as "Customize footer"; `footer-text.ts` shows the chip in
 * its place in the footer. The root names the plugin because bb scopes a
 * plugin's styles to it, and an icon has no plugin root around it. It lends its
 * element to `footer-text.ts` while it is mounted.
 */
export function createResetChip(store: ResetStore, lend: (icon: Element) => () => void) {
  return function ResetChip() {
    const view = useSyncExternalStore(store.subscribe, store.getView, store.getView);
    const isOld = view.status === "countdown" && view.isOld;
    const ref = useRef<HTMLSpanElement>(null);
    useLayoutEffect(() => lend(ref.current!), []);
    // The glyph says that a reading is old, so the shade alone does not have to.
    const glyph = <Icon name={isOld ? "CloudOff" : "RotateCcw"} aria-hidden="true" />;
    return (
      <span ref={ref} data-bb-plugin="usage-bar" className="contents">
        <span
          className="size-full [&>[data-icon-root]]:size-full"
          style={{ display: "var(--usage-bar-reset-glyph, block)" }}
        >
          {glyph}
        </span>
        {view.status === "countdown" && (
          <Badge
            size="sm"
            variant="outline"
            style={{ display: "var(--usage-bar-reset-chip, none)" }}
            className={isOld ? "opacity-60" : undefined}
          >
            {glyph}
            <span className="min-w-0 truncate tabular-nums">
              <span style={{ display: "var(--usage-bar-reset-word, inline)" }}>Reset </span>
              {view.countdown.value}
            </span>
          </Badge>
        )}
      </span>
    );
  };
}
