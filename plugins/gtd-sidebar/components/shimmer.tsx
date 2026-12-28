import { CompactButton } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";

/** The place of something still loading, still under reduced motion. */
export function Shimmer({ className }: { className: string }) {
  return <Skeleton className={cn("motion-reduce:animate-none", className)} />;
}

/** Two menu rows' worth of space while a menu's choices load. */
export function MenuShimmer({ inset = "px-2" }: { inset?: string }) {
  return ["w-28", "w-20"].map((width) => (
    <div
      key={width}
      aria-hidden
      className={cn("flex h-8 items-center max-md:h-11 pointer-coarse:h-11", inset)}
    >
      <Shimmer className={cn("h-3", width)} />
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
      className="flex h-8 items-center gap-2 px-2 text-xs text-muted-foreground max-md:h-11 pointer-coarse:h-11"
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
