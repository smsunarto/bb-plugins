/** The desktop landing page uses the same per-source reads as the sidebar.
 * Opening one row is the first time a detail, guide or patch is needed. */
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Icon } from "@bb-plugins/ui/icon";
import { Item } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from "react";
import type { NavRow } from "../../core/review.ts";
import { shortAge } from "../format.ts";
import { GitHubAvatar } from "../review-ui.tsx";
import { Pending, RelativeAge } from "../ui.tsx";
import { ChangeStatus } from "./changes-nav.tsx";
import { useGo, type Go } from "./hooks.ts";
import { StateIcon } from "./icons.tsx";
import {
  chooseFilter,
  searchChanges,
  useAccountChoice,
  useChangeList,
  type ChangeSources,
} from "./sources.ts";

const BATCH = 10;
const GROUPS = [
  "For your review",
  "Your pull requests",
  "Other pull requests",
  "Local branches",
] as const;

function groupFor(row: NavRow) {
  if (row.state === "local") return "Local branches";
  if (row.asked) return "For your review";
  return row.mine ? "Your pull requests" : "Other pull requests";
}

function queueGroups(order: readonly NavRow[], recent: boolean) {
  if (recent)
    return [
      {
        label: "Recently updated",
        rows: order.toSorted((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "")),
      },
    ];
  return GROUPS.map((label) => ({
    label,
    rows: order.filter((row) => groupFor(row) === label),
  })).filter((group) => group.rows.length);
}

const QueueRow = memo(function QueueRow({ row, go }: { row: NavRow; go: Go }) {
  return (
    <li
      className="flex min-w-0 items-center gap-2 border-t border-border-hairline py-1"
      data-testid="sc-queue-row"
      data-key={row.key}
    >
      <Item size="row" className="min-w-0 flex-1 cursor-pointer gap-3 py-2" asChild>
        <button type="button" onClick={() => go({ key: row.key })}>
          <span className="flex shrink-0 items-center">
            <StateIcon state={row.state} size={16} />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 truncate text-sm leading-5 font-medium" title={row.title}>
                {row.title}
              </span>
              {row.number !== null ? (
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  #{row.number}
                </span>
              ) : null}
            </span>
            <span className="flex min-w-0 items-center gap-2 text-xs leading-4 text-muted-foreground">
              <span className="min-w-0 truncate" title={row.repo}>
                {row.repo}
              </span>
              {row.branch !== row.title ? (
                <>
                  <span aria-hidden className="hidden @3xl:inline">
                    ·
                  </span>
                  <span
                    className="hidden min-w-0 truncate font-mono text-[11px] @3xl:inline"
                    title={row.branch}
                  >
                    {row.branch}
                  </span>
                </>
              ) : null}
              {row.stack && row.stack.size > 1 ? (
                <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap">
                  <Icon name="Layers" aria-hidden className="size-3" />
                  {row.stack.position} of {row.stack.size}
                </span>
              ) : null}
            </span>
          </span>
          <span className="flex w-27 min-w-0 items-center gap-2 text-xs text-muted-foreground @4xl:w-36">
            {row.author ? (
              <>
                <GitHubAvatar login={row.author} className="size-5 shrink-0" />
                <span className="min-w-0 truncate" title={row.author}>
                  {row.author}
                </span>
              </>
            ) : null}
          </span>
          <ChangeStatus row={row} className="w-32 @4xl:w-44" />
          <span
            className="w-10 shrink-0 text-end text-xs tabular-nums text-(--tertiary-foreground)"
            title={row.updatedAt ?? undefined}
          >
            {row.updatedAt ? <RelativeAge render={(now) => shortAge(row.updatedAt!, now)} /> : null}
          </span>
        </button>
      </Item>
      <Button
        variant="ghost"
        tone="muted"
        size="sm"
        aria-label={`Open files for ${row.title}`}
        onClick={() => go({ key: row.key, tab: "files" })}
        className="shrink-0 gap-1.5 text-xs pointer-coarse:min-h-11"
      >
        <Icon name="FileDiff" aria-hidden />
        Files
      </Button>
    </li>
  );
});

/** Lives with the page so returning from a review keeps the queue's place
 * without leaving the list mounted or subscribing to its sources. */
export function useQueuePlace() {
  const [recent, setRecent] = useState(false);
  const [limits, setLimits] = useState<Record<string, number>>({});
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
  return { recent, setRecent, limits, setLimits, onScroll, restore };
}
type QueuePlace = ReturnType<typeof useQueuePlace>;

function QueueGroup({
  label,
  rows,
  place,
}: {
  label: string;
  rows: readonly NavRow[];
  place: QueuePlace;
}) {
  const go = useGo();
  const limit = place.limits[label] ?? BATCH;
  return (
    <section aria-label={label} className="flex min-w-0 flex-col gap-2">
      <h2 className="m-0 flex items-center gap-2 text-[13px] leading-5 font-semibold">
        {label}
        <Badge variant="count">{rows.length}</Badge>
      </h2>
      <ul className="m-0 flex list-none flex-col p-0">
        {rows.slice(0, limit).map((row) => (
          <QueueRow key={row.key} row={row} go={go} />
        ))}
      </ul>
      {limit < rows.length ? (
        <Button
          size="sm"
          variant="ghost"
          tone="muted"
          className="self-start pointer-coarse:min-h-11"
          onClick={() => place.setLimits((prev) => ({ ...prev, [label]: limit + BATCH }))}
        >
          Show {Math.min(BATCH, rows.length - limit)} more
        </Button>
      ) : null}
    </section>
  );
}

function QueueSkeleton() {
  return (
    <div aria-label="Loading review queue" aria-busy="true" className="flex flex-col gap-2">
      <Skeleton className="h-5 w-36" />
      {[0, 1, 2, 3].map((index) => (
        <div className="flex h-16 items-center gap-3 px-2" key={index}>
          <Skeleton className="size-4" />
          <div className="flex flex-1 flex-col gap-2">
            <Skeleton className={index % 2 ? "h-3.5 w-1/3" : "h-3.5 w-1/2"} />
            <Skeleton className="h-3 w-1/4" />
          </div>
          <Skeleton className="h-4 w-24" />
          <Skeleton className="h-4 w-14" />
        </div>
      ))}
    </div>
  );
}

function QueueHeader({
  filtering,
  recent,
  setRecent,
}: {
  filtering: boolean;
  recent: boolean;
  setRecent: (value: boolean) => void;
}) {
  return (
    <header className="flex min-w-0 items-center gap-3">
      <h1 className="m-0 min-w-0 truncate text-2xl leading-8 font-semibold tracking-[-0.02em]">
        Review queue
      </h1>
      {filtering ? (
        <Button
          variant="ghost"
          size="sm"
          tone="muted"
          className="gap-1.5 text-xs pointer-coarse:min-h-11"
          onClick={() => {
            searchChanges("");
            chooseFilter("all");
          }}
        >
          <Icon name="X" aria-hidden />
          Clear filters
        </Button>
      ) : null}
      <ToggleGroup
        type="single"
        aria-label="Queue order"
        value={recent ? "recent" : "grouped"}
        onValueChange={(value) => {
          if (value) setRecent(value === "recent");
        }}
        className="ms-auto shrink-0 gap-0 rounded-md bg-surface-raised p-1"
      >
        <ToggleGroupItem value="grouped" className="h-6 px-3 text-xs pointer-coarse:h-11">
          Grouped
        </ToggleGroupItem>
        <ToggleGroupItem value="recent" className="h-6 px-3 text-xs pointer-coarse:h-11">
          Recent
        </ToggleGroupItem>
      </ToggleGroup>
    </header>
  );
}

function queueStatus(sources: ChangeSources, hasRows: boolean) {
  const pending =
    (!sources.sources && !sources.sourcesError) ||
    sources.states.some((state) => state.status === "pending");
  const incomplete = sources.states.some(
    (state) => state.status === "failed" || state.status === "stale",
  );
  let note: string | undefined;
  if (sources.sourcesError) note = "Couldn’t read changes.";
  else if (incomplete)
    note = hasRows
      ? "Some sources couldn’t refresh. Showing the last available changes."
      : "Some sources couldn’t refresh.";
  else if (pending && hasRows) note = "Reading more changes…";
  return { pending, note };
}

export function ReviewQueue({ place }: { place: QueuePlace }) {
  const { sources, order, query, filter } = useChangeList();
  const { recent, setRecent, onScroll, restore } = place;
  const account = useAccountChoice();
  const scope = JSON.stringify([account, filter, query, recent]);
  const list = useRef<HTMLDivElement>(null);
  const hasRows = order.length > 0;
  useLayoutEffect(() => restore(list.current, scope, hasRows), [hasRows, scope, restore]);
  const groups = useMemo(() => queueGroups(order, recent), [order, recent]);
  const { pending, note } = queueStatus(sources, hasRows);
  const filtering = Boolean(query.trim()) || filter !== "all";
  const empty = filtering
    ? "No changes match these filters."
    : "Open pull requests and checkout branches will appear here.";
  return (
    <div
      ref={list}
      onScroll={onScroll}
      data-testid="sc-review-empty"
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <div
        data-testid="sc-review-queue"
        className="mx-auto flex max-w-5xl flex-col gap-7 px-6 pt-7 pb-10 @5xl:px-10 @5xl:pt-10"
      >
        <QueueHeader filtering={filtering} recent={recent} setRecent={setRecent} />
        {note ? (
          <output className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            <Pending pending={pending} />
            <span className="min-w-0 truncate" title={sources.sourcesError ?? note}>
              {note}
            </span>
          </output>
        ) : null}
        {hasRows
          ? groups.map((group) => <QueueGroup key={group.label} {...group} place={place} />)
          : null}
        {!hasRows && pending ? <QueueSkeleton /> : null}
        {!hasRows && !pending && !note ? <EmptyState message={empty} /> : null}
      </div>
    </div>
  );
}
