/**
 * One line of the banner: icon, title, task, what you need to know, and one action, in the same
 * lanes on every row. In a narrow pane the title takes the first line and the rest the second.
 */
import { cn } from "@bb-plugins/ui/utils";
import type { ReactNode } from "react";

/** The box around a `RowLine`: a button or a link. */
export const ROW_GRID =
  "grid min-w-0 flex-1 grid-cols-[auto_auto_minmax(0,1fr)] items-center gap-x-2.5 gap-y-px py-2 ps-3.5 max-md:gap-y-0.5 max-md:py-2.5 text-start @lg:h-10 @lg:grid-cols-[0.875rem_minmax(0,1fr)_5.875rem_7.125rem] @lg:py-0";
/**
 * In Needs you a wide row has one more lane, for Dismiss, between the task and the fact: the
 * fact's track is wider by it, and `DISMISS_LANE` keeps the fact out of it.
 */
export const ASK_GRID = cn(ROW_GRID, "@lg:grid-cols-[0.875rem_minmax(0,1fr)_5.875rem_9.375rem]");
export const DISMISS_LANE = "@lg:ps-9";
/** The last lane: a button, or a chevron that says the row opens. */
export const ROW_END = "flex min-w-13.5 shrink-0 items-center justify-end";

/** A fact in the words a row has room for. */
export type FactTone = "warn" | "bad" | "quiet";
const FACT_TONE: Record<FactTone, string> = {
  warn: "text-warning-text",
  bad: "text-destructive-text",
  quiet: "text-muted-foreground",
};
export const Fact = ({ tone = "quiet", children }: { tone?: FactTone; children: string }) => (
  <span className={cn("min-w-0 truncate text-xs", FACT_TONE[tone])} title={children}>
    {children}
  </span>
);

export function RowLine(props: {
  icon: ReactNode;
  title: string;
  taskKey: string | null;
  fact: ReactNode;
  /** Done with: sent, or read before. */
  dim?: boolean;
  factClassName?: string;
}) {
  const { icon, title, taskKey, fact, dim = false, factClassName } = props;
  return (
    <>
      <span className="row-start-2 flex @lg:row-start-1">{icon}</span>
      <span
        data-captain-title=""
        title={title}
        className={cn(
          "col-span-full col-start-1 row-start-1 truncate text-sm font-medium [unicode-bidi:plaintext] @lg:col-span-1 @lg:col-start-2",
          dim ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {title}
      </span>
      {taskKey === null ? null : (
        <span
          title={taskKey}
          className="col-start-2 row-start-2 max-w-[14ch] truncate font-mono text-2xs text-muted-foreground @lg:col-start-3 @lg:row-start-1"
        >
          {taskKey}
        </span>
      )}
      <span
        className={cn(
          "row-start-2 flex min-w-0 items-center @lg:col-start-4 @lg:col-end-5 @lg:row-start-1 @lg:justify-end",
          taskKey === null ? "col-start-2 col-end-4" : "col-start-3",
          factClassName,
        )}
      >
        {fact}
      </span>
    </>
  );
}
