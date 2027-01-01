// The Usage page's shape before its numbers. The page itself loads when it is
// first opened, so what holds its place is here, with the layout both share.
import { Skeleton } from "@bb-plugins/ui/skeleton";
import type { UsageStats } from "../../core/reply/usage";

/** One row's columns; calls and threads need a wider page than a phone. */
export const COLUMNS =
  "grid w-full grid-cols-[8.5rem_minmax(0,1fr)_3.5rem] items-center gap-3 @lg:grid-cols-[8.5rem_minmax(0,1fr)_3.5rem_3.5rem_3.5rem]";
export const WIDE = "hidden @lg:block";
/** The line between the figures and the table, as high with its button as without. */
export const STATUS_ROW =
  "flex min-h-7 items-center gap-2 text-xs text-muted-foreground max-md:min-h-11 pointer-coarse:min-h-11";

/** The page's shape before the first numbers. The first count reads every thread, so it says how far it is. */
export function UsageSkeleton({ scan }: { scan: UsageStats["scan"] }) {
  const progress =
    scan === null || scan.total === 0
      ? "Counting replies…"
      : `Counting replies: ${scan.done.toLocaleString()} of ${count(scan.total, "thread")}`;
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a loading region, not a form's output
    <output aria-label="Loading usage" className="@container flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 @lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className="h-17" />
        ))}
      </div>
      <div className={STATUS_ROW}>
        <p className="m-0 min-w-0 truncate tabular-nums" title={progress}>
          {progress}
        </p>
      </div>
      <div className="flex flex-col">
        <Skeleton className="mb-1 h-8" />
        {Array.from({ length: 12 }, (_, index) => (
          <div key={index} className={`${COLUMNS} h-8 px-3 max-md:h-11 pointer-coarse:h-11`}>
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-1.5" style={{ width: `${100 - index * 7}%` }} />
            <Skeleton className="h-4" />
            <Skeleton className={`h-4 ${WIDE}`} />
            <Skeleton className={`h-4 ${WIDE}`} />
          </div>
        ))}
      </div>
    </output>
  );
}

/** "1 thread", "1,204 threads". */
export function count(value: number, noun: string): string {
  return `${value.toLocaleString()} ${noun}${value === 1 ? "" : "s"}`;
}
