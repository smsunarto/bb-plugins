import type { ReactNode } from "react";
import { CompactButton } from "@bb-plugins/ui/button";
import type { ArchiveEndState } from "../../hooks/use-archived-threads";
import { FailedRead } from "../shimmer";

/** What follows the Archived rows: more of them, loading or on request, or why there are none. */
export function ArchiveEnd({
  state,
  isEmpty,
  onShowMore,
  onRetry,
  isCompactViewport,
  children,
}: {
  state: ArchiveEndState;
  isEmpty: boolean;
  onShowMore: () => void;
  onRetry: () => void;
  isCompactViewport: boolean;
  /** Placeholder rows. */
  children: ReactNode;
}) {
  if (state === "loading") {
    return (
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- polite live region for the load
      <div role="status" aria-label="Loading archived threads">
        {children}
      </div>
    );
  }
  if (state === "failed") return <FailedRead name="archived threads" onRetry={onRetry} />;
  if (state === "more") {
    return (
      <CompactButton
        variant="ghost"
        size="sm"
        aria-label="Show more archived threads"
        className={isCompactViewport ? "gtd-archive-more h-11" : "gtd-archive-more"}
        onClick={onShowMore}
      >
        Show more
      </CompactButton>
    );
  }
  return isEmpty ? (
    <p className="gtd-archive-empty text-xs text-muted-foreground">No archived threads</p>
  ) : null;
}
