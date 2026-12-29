import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { useSyncExternalStore } from "react";
import { chipText, isMarked, USUAL_TEXT } from "./chip-text.ts";
import type { ResetStore, ResetView } from "./reset-store.ts";

/** The glyph carries what the words leave out: a reading that is old, or none. */
function glyphOf(view: ResetView): string {
  if (view.status === "unread") return "AlertCircle";
  return view.status === "ready" && view.isOld ? "CloudOff" : "RotateCcw";
}

/**
 * bb's icon for the footer item. Its words are hidden wherever bb draws the
 * item as an icon, such as the More menu; `footer-text.ts` shows them in the
 * footer. The root names the plugin because bb scopes a plugin's styles to it,
 * and an icon has no plugin root around it.
 */
export function createResetChip(store: ResetStore) {
  return function ResetChip() {
    const view = useSyncExternalStore(store.subscribe, store.getView, store.getView);
    const text = chipText(view);
    const isOld = view.status === "ready" && view.isOld;
    return (
      <span
        data-bb-plugin="usage-bar"
        data-usage-bar-reset={view.status === "ready" ? view.chip.kind : view.status}
        data-old={isOld || undefined}
        className="flex size-full min-w-0 items-center justify-center gap-1"
      >
        <Icon
          name={glyphOf(view)}
          aria-hidden="true"
          className="size-4 shrink-0 opacity-80"
          style={isMarked(view) ? undefined : { display: "var(--usage-bar-reset-glyph, block)" }}
        />
        {(["long", "short"] as const).map((form) => (
          <span
            key={form}
            data-usage-bar-text={form}
            style={{ display: `var(--usage-bar-reset-${form}, none)` }}
            className={`min-w-0 truncate font-medium tabular-nums ${form === "long" ? "text-xs" : "max-w-full text-2xs"} ${isOld ? "opacity-60" : ""}`}
          >
            {text ? (
              text[form]
            ) : (
              <Skeleton className={`overflow-hidden ${form === "long" ? "h-3" : "h-2"}`}>
                <span className="invisible">{USUAL_TEXT[form]}</span>
              </Skeleton>
            )}
          </span>
        ))}
      </span>
    );
  };
}
