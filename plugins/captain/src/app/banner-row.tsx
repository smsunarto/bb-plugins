/**
 * One row of the banner, in one order everywhere: what it is (icon, title, task), how it stands
 * (the fact), then what to do (its button, and last, at the edge, the X that dismisses it). A wide
 * pane has it all on one line, in the same lanes on every list. A narrower one gives the title a
 * line of its own over the task and the fact.
 */
import { cn } from "@bb-plugins/ui/utils";
import type { ReactNode, Ref } from "react";

/**
 * The box around a `RowLine`: a button or a link. In a small window, where a finger's targets and
 * type are larger, both lanes give up the room that leaves the title its 40%.
 */
export const ROW_GRID =
  "grid min-w-0 flex-1 [--fact:7.25rem] [--task:5.375rem] max-md:[--fact:6.625rem] max-md:[--task:4.375rem] grid-cols-[0.875rem_minmax(0,1fr)] items-center gap-x-2.5 gap-y-px py-2 ps-3.5 max-md:gap-y-0.5 max-md:py-2.5 text-start @2xl:h-10 @2xl:grid-cols-[0.875rem_minmax(0,1fr)_var(--task)_var(--fact)] @2xl:py-0";
/**
 * A row a phone leaves out until the user asks for all of them. It stays mounted, so that the list
 * counts what its change says. While the list slides over it, it is still drawn.
 */
export const FOLDED_ROW =
  "hidden! in-data-captain-sliding:transition-[display] in-data-captain-sliding:transition-discrete in-data-captain-sliding:duration-200";
/** The button's lane, as wide on every row as its longest label needs. */
export const ROW_END = "ms-2.5 flex min-w-16 shrink-0 items-center justify-end max-md:min-w-18";
/** In Needs you that is Ship's "Checking…". */
export const ASK_END = cn(ROW_END, "min-w-22 max-md:min-w-25.5");
/** The X's lane, from the width that has room for one: clear of the button by more than a finger's reach. */
export const ROW_EDGE =
  "ms-2.5 flex w-6.5 shrink-0 items-center justify-center @max-lg:hidden max-md:ms-3.5 max-md:w-8.5 pointer-coarse:ms-3.5 pointer-coarse:w-8.5";

/** A fact in the words a row has room for. */
export type FactTone = "warn" | "bad" | "quiet";
const FACT_TONE: Record<FactTone, string> = {
  warn: "text-warning-text",
  bad: "text-destructive-text",
  quiet: "text-muted-foreground",
};
/** The most letters a fact has beside its task on a phone. */
const FACT_MAX = 20;
export const Fact = (props: {
  ref?: Ref<HTMLElement>;
  tone?: FactTone;
  /** One that is too long says only what comes before its colon: the tooltip has it whole. */
  children: string;
}) => {
  const { ref, tone = "quiet", children } = props;
  return (
    <span ref={ref} className={cn("min-w-0 truncate text-xs", FACT_TONE[tone])} title={children}>
      {children.length > FACT_MAX ? children.split(":")[0] : children}
    </span>
  );
};

export function RowLine(props: {
  icon: ReactNode;
  title: string;
  taskKey: string | null;
  fact: ReactNode;
  /** Done with: sent, or read before. */
  dim?: boolean;
}) {
  const { icon, title, taskKey, fact, dim = false } = props;
  return (
    <>
      <span className="flex">{icon}</span>
      <span
        data-captain-title=""
        title={title}
        className={cn(
          "truncate text-sm font-medium [unicode-bidi:plaintext]",
          dim ? "text-muted-foreground" : "text-foreground",
        )}
      >
        {title}
      </span>
      {/* On a line of their own, the task gives way so that the fact is read in full. It is as high
          whatever the fact says, so a review that lands moves no row. */}
      <span className="col-start-2 flex min-w-0 items-center gap-2.5 @2xl:contents">
        {taskKey === null ? null : (
          <span
            data-captain-row-task=""
            title={taskKey}
            className="max-w-[14ch] min-w-0 truncate font-mono text-2xs text-muted-foreground @2xl:col-start-3"
          >
            {taskKey}
          </span>
        )}
        <span
          data-captain-fact=""
          className="flex min-h-[1lh] max-w-full min-w-0 shrink-0 items-center text-xs @2xl:col-start-4 @2xl:justify-end"
        >
          {fact}
        </span>
      </span>
    </>
  );
}
