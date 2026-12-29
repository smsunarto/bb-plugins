/**
 * The page with no Change open: what needs the reader now, at every width.
 * The nav beside it (a phone's drawer) lists every Change by repository and
 * stack; this page groups across repositories by the one thing to do, and
 * folds away whatever asks nothing. Both draw from the same per-source reads.
 */
import { Icon } from "@bb-plugins/ui/icon";
import { Item } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import {
  memo,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type UIEvent,
} from "react";
import { attention, type Need } from "../../core/attention.ts";
import type { NavRow } from "../../core/review.ts";
import { cx } from "../format.ts";
import { DisclosureChevron, RETRY_ROW_CLASS, RetryButton } from "../ui.tsx";
import { useGo, type Go } from "./hooks.ts";
import { StateIcon } from "./icons.tsx";
import {
  accountsTrouble,
  chooseFilter,
  searchChanges,
  useAccountChoice,
  useChangeList,
  type ChangeSources,
} from "./sources.ts";

const NEED: Record<Need, { label: string; icon: string; tone: string }> = {
  review: { label: "Needs your review", icon: "MessageSquare", tone: "text-warning" },
  merge: { label: "Ready to merge", icon: "GitMerge", tone: "text-success-foreground" },
  changes: { label: "Changes requested", icon: "Edit", tone: "text-destructive-text" },
  conflicts: { label: "Conflicts", icon: "AlertTriangle", tone: "text-destructive-text" },
  checks: { label: "Checks failed", icon: "CircleX", tone: "text-destructive-text" },
};

/** One line's height, for headings, rows and their placeholders alike. */
const LINE = "h-9 max-md:h-11 pointer-coarse:h-11";
/** A line that is no button keeps the box a row's transparent border gives it. */
const STILL = cx("flex min-w-0 items-center gap-3 border border-transparent px-3", LINE);
/** A row that acts on the list rather than opening a Change. */
const QUIET_ROW =
  "cursor-pointer gap-3 px-3 py-0 text-[13px] leading-5 font-normal text-muted-foreground max-md:text-sm";
/** The icon column every line starts with, so titles and headings share one left edge. */
const LEAD = "flex w-4 shrink-0 items-center justify-center";

// ── Rows ───────────────────────────────────────────────────────────────

/** Up and Down step through the rows, Home and End jump, across groups; Enter is the button's own. */
function stepRows(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
    return;
  const queue = event.currentTarget.closest("[data-queue]");
  const stops = [...(queue?.querySelectorAll<HTMLElement>("[data-queue-stop]") ?? [])];
  const at = stops.indexOf(event.currentTarget);
  const to = {
    ArrowDown: Math.min(at + 1, stops.length - 1),
    ArrowUp: Math.max(at - 1, 0),
    Home: 0,
    End: stops.length - 1,
  }[event.key];
  if (to === undefined) return;
  event.preventDefault();
  stops[to]!.focus();
}

/** What the row leaves out, for whoever hovers it: the full title, then where it lives and its status in full. */
function rowTip(row: NavRow): string {
  const place = [
    row.number === null ? row.repo : `${row.repo} #${row.number}`,
    row.branch === row.title ? null : row.branch,
    row.mine ? null : row.author,
    row.line,
  ];
  return `${row.title}\n${place.filter(Boolean).join(" · ")}`;
}

/** Memoized on its row object, which keeps its identity while it is unchanged. */
const QueueRow = memo(function QueueRow({
  row,
  quiet,
  showRepo,
  go,
}: {
  row: NavRow;
  /** It needs nothing: dimmed, with its state in place of a heading's words. */
  quiet: boolean;
  showRepo: boolean;
  go: Go;
}) {
  // Whose work it is only when it is someone else's, and the repository only among several.
  const meta = [
    row.mine ? null : row.author,
    showRepo ? row.repo.slice(row.repo.lastIndexOf("/") + 1) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <li>
      <Item size="row" asChild className={cx("cursor-pointer gap-3 px-3 py-0", LINE)}>
        <button
          type="button"
          data-testid="sc-queue-row"
          data-key={row.key}
          data-queue-stop
          title={rowTip(row)}
          onKeyDown={stepRows}
          onClick={() => go({ key: row.key })}
        >
          <span className={LEAD}>{quiet ? <StateIcon state={row.state} quiet /> : null}</span>
          <span
            className={cx(
              "min-w-0 flex-1 truncate text-[13px] leading-5 max-md:text-sm",
              quiet ? "text-muted-foreground" : "font-medium",
            )}
          >
            {row.title}
          </span>
          {meta ? (
            <span className="hidden max-w-48 shrink-0 truncate text-xs leading-4 text-muted-foreground @lg:block">
              {meta}
            </span>
          ) : null}
        </button>
      </Item>
    </li>
  );
});

function Rows({
  id,
  rows,
  ...props
}: {
  id?: string;
  rows: readonly NavRow[];
  quiet: boolean;
  showRepo: boolean;
  go: Go;
}) {
  return (
    <ul id={id} className="m-0 flex list-none flex-col p-0">
      {rows.map((row) => (
        <QueueRow key={row.key} row={row} {...props} />
      ))}
    </ul>
  );
}

/** A group's heading: its icon, its words and how many it holds. */
function Heading({
  icon,
  label,
  count,
  quiet = false,
}: {
  icon: ReactNode;
  label: string;
  count: number;
  quiet?: boolean;
}) {
  return (
    <h2
      className={cx(
        STILL,
        "m-0 text-[13px] leading-5 text-muted-foreground max-md:text-sm",
        quiet ? "font-normal" : "font-medium",
      )}
    >
      <span className={LEAD}>{icon}</span>
      <HeadingText label={label} count={count} />
    </h2>
  );
}

function HeadingText({ label, count }: { label: string; count: number }) {
  return (
    <span className="flex min-w-0 items-baseline gap-2">
      <span className="min-w-0 truncate" title={label}>
        {label}
      </span>
      <span className="shrink-0 font-normal tabular-nums opacity-70">{count.toLocaleString()}</span>
    </span>
  );
}

const REST = "Everything else";

/** Everything that asks nothing of the reader: folded, or open under a search that may name one. */
function Rest({
  rows,
  open,
  onToggle,
  ...props
}: {
  rows: readonly NavRow[];
  open: boolean;
  /** Absent while a search holds the group open. */
  onToggle?: () => void;
  showRepo: boolean;
  go: Go;
}) {
  const id = useId();
  return (
    <section aria-label={REST}>
      {onToggle ? (
        <h2 className="m-0">
          <Item size="row" asChild className={cx(QUIET_ROW, LINE)}>
            <button
              type="button"
              aria-expanded={open}
              aria-controls={id}
              data-queue-stop
              onKeyDown={stepRows}
              onClick={onToggle}
            >
              <span className={LEAD}>
                <DisclosureChevron open={open} />
              </span>
              <HeadingText label={REST} count={rows.length} />
            </button>
          </Item>
        </h2>
      ) : (
        <Heading icon={null} label={REST} count={rows.length} quiet />
      )}
      {open ? <Rows id={id} rows={rows} quiet {...props} /> : null}
    </section>
  );
}

// ── Loading, trouble and nothing ───────────────────────────────────────

function QueueSkeleton({ lines = 4 }: { lines?: number }) {
  return (
    <div aria-label="Loading changes" aria-busy="true" className="flex flex-col">
      {["w-32", "w-2/3", "w-1/2", "w-3/5"].slice(0, lines).map((width, index) => (
        <div className={STILL} key={width}>
          <span className={LEAD}>
            {index === 0 ? <Skeleton className="size-4 rounded-full" /> : null}
          </span>
          <Skeleton className={cx("h-3", width)} />
        </div>
      ))}
    </div>
  );
}

/** A quiet line in the rows' own columns. */
function Line({ children, action }: { children: string; action?: ReactNode }) {
  return (
    <div
      className={cx(
        STILL,
        "text-[13px] leading-5 text-muted-foreground max-md:text-sm",
        RETRY_ROW_CLASS,
      )}
    >
      <span className={LEAD} />
      <output className="min-w-0 truncate" title={children}>
        {children}
      </output>
      {action}
    </div>
  );
}

function readState(sources: ChangeSources) {
  const troubled = sources.states.filter(
    (state) => state.status === "failed" || state.status === "stale",
  );
  let trouble: string | null = null;
  if (sources.sourcesError) trouble = "Couldn’t read changes";
  else if (troubled.length === 1) {
    const [only] = troubled;
    const name = only!.kind === "account" ? "GitHub" : only!.name;
    if (only!.kind === "accounts") trouble = accountsTrouble(only!);
    else trouble = only!.status === "failed" ? `Couldn’t read ${name}` : `${name} couldn’t refresh`;
  } else if (troubled.length > 1) trouble = `${troubled.length} sources couldn’t refresh`;
  return {
    trouble,
    /** Whether any source was ever read, so its rows are known. */
    read: sources.states.some((state) => state.at !== null),
    retrying:
      (sources.sourcesError !== null && sources.sourcesFetching) ||
      troubled.some((state) => sources.retrying.has(state.id)),
    retry: () => {
      if (sources.sourcesError) sources.retrySources();
      const signIns = troubled.find((state) => state.kind === "accounts");
      // One ask covers every place that failed.
      if (signIns) sources.refetch(signIns);
      for (const state of troubled) if (state.kind !== "accounts") sources.refetch(state);
    },
  };
}

/**
 * What stands where the groups would. "Nothing needs you" is said only once
 * every source has answered: one still being read, or in trouble, may need something.
 */
function nothingText(list: {
  hasRows: boolean;
  read: boolean;
  trouble: string | null;
  searching: boolean;
  filtering: boolean;
}): string | null {
  if (!list.hasRows && list.filtering && list.read) return "No changes match";
  if (list.trouble) return null;
  if (!list.hasRows) return "No open changes";
  // The matches are listed right below.
  return list.searching ? null : "Nothing needs you";
}

/** The place of the groups while there are none: a placeholder, or why there are none. */
function NoNeeds({ pending, ...list }: Parameters<typeof nothingText>[0] & { pending: boolean }) {
  if (pending) return list.hasRows ? <QueueSkeleton lines={1} /> : <QueueSkeleton />;
  const text = nothingText(list);
  return text ? <Line>{text}</Line> : null;
}

function ClearFilters() {
  return (
    <Item size="row" asChild className={cx(QUIET_ROW, LINE)}>
      <button
        type="button"
        data-queue-stop
        onKeyDown={stepRows}
        onClick={() => {
          searchChanges("");
          chooseFilter("all");
        }}
      >
        <span className={LEAD}>
          <Icon name="X" aria-hidden className="size-3.5" />
        </span>
        <span className="min-w-0 truncate" title="Clear filters">
          Clear filters
        </span>
      </button>
    </Item>
  );
}

// ── The page ───────────────────────────────────────────────────────────

/** Lives with the page so returning from a review keeps the queue's place
 * without leaving the list mounted or subscribing to its sources. */
export function useQueuePlace() {
  const [restOpen, setRestOpen] = useState(false);
  const scroll = useRef({ scope: "", top: 0 });
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    scroll.current.top = event.currentTarget.scrollTop;
  };
  const restore = useCallback((element: HTMLDivElement | null, scope: string, hasRows: boolean) => {
    if (!element) return;
    const saved = scroll.current;
    if (saved.scope !== scope) {
      scroll.current = { scope, top: 0 };
      if (saved.top) element.scrollTop = 0;
      return;
    }
    if (!hasRows || !saved.top || typeof ResizeObserver === "undefined") return;
    // Wait for the rows to have a layout before applying the previous offset.
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      element.scrollTop = saved.top;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return { restOpen, setRestOpen, onScroll, restore };
}
type QueuePlace = ReturnType<typeof useQueuePlace>;

export function ReviewQueue({ place }: { place: QueuePlace }) {
  const { sources, order, query, filter } = useChangeList();
  const { restOpen, setRestOpen, onScroll, restore } = place;
  const go = useGo();
  const account = useAccountChoice();
  const scope = JSON.stringify([account, filter, query]);
  const list = useRef<HTMLDivElement>(null);
  const hasRows = order.length > 0;
  useLayoutEffect(() => restore(list.current, scope, hasRows), [hasRows, scope, restore]);
  const { needs, rest } = useMemo(() => attention(order), [order]);
  const showRepo = useMemo(() => new Set(order.map((row) => row.repo)).size > 1, [order]);
  const { read, trouble, retry, retrying } = readState(sources);
  const searching = Boolean(query.trim());
  const filtering = searching || filter !== "all";

  return (
    <div
      ref={list}
      onScroll={onScroll}
      data-testid="sc-review-empty"
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <div
        data-testid="sc-review-queue"
        data-queue
        className="mx-auto flex max-w-3xl flex-col gap-3 px-2 pt-2 pb-[max(2.5rem,var(--plugin-page-bottom-inset,0px))] @3xl:px-6 @3xl:pt-6"
      >
        {filtering ? <ClearFilters /> : null}
        {needs.map(({ need, rows }) => (
          <section key={need} aria-label={NEED[need].label}>
            <Heading
              icon={
                <Icon
                  name={NEED[need].icon}
                  aria-hidden
                  className={cx("size-4", NEED[need].tone)}
                />
              }
              label={NEED[need].label}
              count={rows.length}
            />
            <Rows rows={rows} quiet={false} showRepo={showRepo} go={go} />
          </section>
        ))}
        {needs.length === 0 ? (
          <NoNeeds
            hasRows={hasRows}
            read={read}
            pending={sources.pending}
            trouble={trouble}
            searching={searching}
            filtering={filtering}
          />
        ) : null}
        {trouble ? (
          <Line action={<RetryButton pending={retrying} onClick={retry} />}>{trouble}</Line>
        ) : null}
        {rest.length > 0 ? (
          <Rest
            rows={rest}
            open={restOpen || searching}
            onToggle={searching ? undefined : () => setRestOpen((open) => !open)}
            showRepo={showRepo}
            go={go}
          />
        ) : null}
        {/* More may come. Last, so nothing sits below it to move when it goes. */}
        {sources.pending && needs.length > 0 ? <QueueSkeleton lines={1} /> : null}
      </div>
    </div>
  );
}
