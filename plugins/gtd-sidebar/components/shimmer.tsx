import type { CSSProperties } from "react";
import { CompactButton } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import type { RowColumns } from "./inbox/thread-row-frame";

/** As tall as a menu row, on a phone too. */
const LINE = "flex h-8 items-center max-md:h-11 pointer-coarse:h-11";

/** The place of something still loading, still under reduced motion. */
export function Shimmer({ className }: { className: string }) {
  return <Skeleton className={cn("motion-reduce:animate-none", className)} />;
}

/** A thread row still loading, sized and inset like a loaded one, so rows land where it stood. */
export function RowShimmer({
  columns,
  depth = 0,
  isShelved = false,
  className,
  isCompactViewport,
}: {
  columns: RowColumns;
  depth?: number;
  isShelved?: boolean;
  className: string;
  isCompactViewport: boolean;
}) {
  return (
    <div
      aria-hidden
      data-gtd-columns={columns}
      data-gtd-shelved={isShelved ? "" : undefined}
      style={{ "--gtd-depth": depth } as CSSProperties}
      className={cn("gtd-shimmer-row", isCompactViewport ? "h-11" : "gtd-placeholder-row")}
    >
      <Shimmer className={cn("h-3", className)} />
    </div>
  );
}

/** Two rows' worth of space, or `rows`, while a menu's or a form's choices load. */
export function MenuShimmer({ inset = "px-2", rows = 2 }: { inset?: string; rows?: 1 | 2 }) {
  return ["h-3 w-28", "h-3 w-20"].slice(-rows).map((size) => (
    <div key={size} aria-hidden className={cn(LINE, inset)}>
      <Shimmer className={size} />
    </div>
  ));
}

/** One line for what could not be read, with Retry; it shimmers while that runs. */
export function FailedRead({
  name,
  retrying = false,
  onRetry,
}: {
  name: string;
  retrying?: boolean;
  onRetry: () => void;
}) {
  const message = `Couldn’t load ${name}.`;
  return (
    <div
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- polite live region
      role="status"
      className={cn(LINE, "gtd-failed text-xs text-muted-foreground")}
    >
      {retrying ? (
        <Shimmer className="h-3 w-3/4" />
      ) : (
        <>
          <span className="min-w-0 flex-1 truncate" title={message}>
            {message}
          </span>
          <CompactButton
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0 max-md:h-11 pointer-coarse:h-11"
            onClick={onRetry}
          >
            Retry
          </CompactButton>
        </>
      )}
    </div>
  );
}
