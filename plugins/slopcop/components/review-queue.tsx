import { memo, useEffect, useId, useRef, useState } from "react";
import {
  experimental_saveFile as saveFile,
  experimental_useRpcQuery as useRpcQuery,
  useRpc,
  type PluginRpcResult,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { DelayedLoading } from "@bb-plugins/ui/delayed-loading";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@bb-plugins/ui/dropdown-menu";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@bb-plugins/ui/empty";
import { Icon } from "@bb-plugins/ui/icon";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@bb-plugins/ui/input-group";
import { Label } from "@bb-plugins/ui/label";
import { isImeComposing } from "@bb-plugins/ui/lib/ime-keyboard";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import { toast } from "sonner";
import { shortAge } from "../lib/age";
import {
  feedbackContract,
  filters,
  PAGE_SIZE,
  type ReviewRow,
  type ReviewSearch,
} from "../lib/feedback-contract";
import { Author, Hint, PriorityGlyph } from "./glyphs";
import { SlopCopViews } from "./views";

const FILTER_LABEL = { all: "All reviews", pending: "Needs feedback", reviewed: "Reviewed" };
const EVERY_REPO = "all";
const ICON_BUTTON = "max-md:size-11 pointer-coarse:size-11";

type ReviewPage = PluginRpcResult<typeof feedbackContract.listReviews>;
type Change = (changes: Partial<ReviewSearch>) => void;

export function useReviews(params: ReviewSearch) {
  return useRpcQuery({ contract: feedbackContract, method: "listReviews", input: params });
}

function repoName(repo: string) {
  return repo.split("/").pop();
}

function useExport() {
  const rpc = useRpc<typeof feedbackContract>();
  const [busy, setBusy] = useState(false);
  async function run() {
    setBusy(true);
    try {
      const entries = [];
      let after: string | null = null;
      do {
        const page: PluginRpcResult<typeof feedbackContract.exportFeedback> = await rpc.call(
          "exportFeedback",
          { after },
        );
        entries.push(...page.entries);
        after = page.next;
      } while (after);
      if (entries.length === 0) {
        toast.info("Save feedback on a review to export it.");
        return;
      }
      await saveFile({
        fileName: "slopcop-feedback.json",
        blob: new Blob([JSON.stringify(entries, null, 2)], { type: "application/json" }),
      });
    } catch {
      toast.error("Could not export feedback. Try again.");
    } finally {
      setBusy(false);
    }
  }
  return { busy, run };
}

function FilterMenu({
  params,
  repos,
  offline,
  onChange,
}: {
  params: ReviewSearch;
  /** Undefined until the first page of reviews names them. */
  repos: string[] | undefined;
  offline: boolean;
  onChange: Change;
}) {
  const feedback = useExport();
  return (
    <DropdownMenu>
      <Hint label="Filter and export">
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            tone="muted"
            size="icon-sm"
            aria-label="Filter and export"
            className={ICON_BUTTON}
          >
            <Icon name="SlidersHorizontal" aria-hidden />
          </Button>
        </DropdownMenuTrigger>
      </Hint>
      <DropdownMenuContent
        align="end"
        mobileTitle="Filter and export"
        className="w-60 max-md:w-full"
      >
        <DropdownMenuLabel>Status</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={params.filter}
          onValueChange={(filter) => onChange({ filter: filters.parse(filter) })}
        >
          {filters.options.map((value) => (
            <DropdownMenuRadioItem key={value} value={value}>
              {FILTER_LABEL[value]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Repository</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={params.repo ?? EVERY_REPO}
          onValueChange={(repo) => onChange({ repo: repo === EVERY_REPO ? null : repo })}
        >
          <DropdownMenuRadioItem value={EVERY_REPO}>All repositories</DropdownMenuRadioItem>
          {repos === undefined ? (
            <output className="block px-2 py-2">
              <span className="sr-only">Loading repositories</span>
              <Skeleton className="h-4 w-36" />
            </output>
          ) : null}
          {repos?.map((repo) => (
            <DropdownMenuRadioItem key={repo} value={repo}>
              <span className="truncate" title={repo}>
                {repo}
              </span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={offline || feedback.busy} onSelect={() => void feedback.run()}>
          <Icon name="Download" aria-hidden />
          Export feedback
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function SearchField({
  query,
  focus,
  onChange,
  onClose,
}: {
  query: string;
  /** Rises each time the reader asks for search, so a second `/` returns to the field. */
  focus: number;
  onChange: (query: string) => void;
  onClose: () => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sent = useRef(query);
  useEffect(() => {
    // The URL repeating this field's own query must not undo what was typed since.
    if (query === sent.current) return;
    sent.current = query;
    clearTimeout(timer.current);
    if (input.current) input.current.value = query;
  }, [query]);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!focus) return;
    input.current?.focus();
    input.current?.select();
  }, [focus]);
  function close() {
    clearTimeout(timer.current);
    if (query) onChange("");
    onClose();
  }
  return (
    <InputGroup className="shrink-0 rounded-none border-0 border-b border-border bg-transparent px-1 shadow-none has-[[data-slot=input-group-control]:focus-visible]:border-border has-[[data-slot=input-group-control]:focus-visible]:ring-0">
      {/* A label, because bb Monokai draws its own field around inputs whose aria-label is "Search…". */}
      <Label htmlFor={id} className="sr-only">
        Search reviews
      </Label>
      <InputGroupAddon>
        <Icon name="Search" aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        type="search"
        id={id}
        placeholder="Search PRs, authors, or rules…"
        maxLength={200}
        ref={input}
        defaultValue={query}
        className="[&::-webkit-search-cancel-button]:hidden"
        onKeyDown={(event) => {
          if ((event.key !== "Escape" && event.key !== "Enter") || isImeComposing(event)) return;
          event.preventDefault();
          event.stopPropagation();
          // Hand the keyboard back to J and K. Enter keeps the results.
          event.currentTarget
            .closest<HTMLElement>("[data-review-inbox]")
            ?.focus({ preventScroll: true });
          if (event.key === "Escape") close();
        }}
        onChange={(event) => {
          const { value } = event.currentTarget;
          clearTimeout(timer.current);
          timer.current = setTimeout(() => {
            sent.current = value;
            onChange(value);
          }, 220);
        }}
      />
      <InputGroupAddon align="inline-end">
        <InputGroupButton size="icon-xs" aria-label="Close search" onClick={close}>
          <Icon name="X" aria-hidden />
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
}

function ActiveFilters({ params, onChange }: { params: ReviewSearch; onChange: Change }) {
  const active = [
    params.filter === "all"
      ? null
      : { label: FILTER_LABEL[params.filter], clear: { filter: "all" } as const },
    params.repo ? { label: repoName(params.repo)!, clear: { repo: null } } : null,
  ].filter((item) => item !== null);
  if (!active.length) return null;
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-1.5 border-b border-border px-3 py-2">
      {active.map(({ label, clear }) => (
        <Button
          key={label}
          variant="outline"
          size="xs"
          aria-label={`Clear filter: ${label}`}
          className="min-w-0 shrink max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={() => onChange(clear)}
        >
          <span className="truncate" title={label}>
            {label}
          </span>
          <Icon name="X" className="size-3 text-muted-foreground" aria-hidden />
        </Button>
      ))}
    </div>
  );
}

function findingsLabel({ findingCount, topPriority }: ReviewRow) {
  const count = findingCount === 1 ? "1 finding" : `${findingCount} findings`;
  return topPriority === null ? count : `${count}, most urgent P${topPriority}`;
}

const ReviewItem = memo(function ReviewItem({
  row,
  age,
  selected,
  onOpen,
}: {
  row: ReviewRow;
  age: string;
  selected: boolean;
  onOpen: (id: string) => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const date = new Date(row.startedAt);
  const title = row.prTitle || `Pull request #${row.prNumber}`;
  return (
    <li>
      <button
        ref={ref}
        type="button"
        onClick={() => onOpen(row.id)}
        aria-current={selected ? "true" : undefined}
        className={cn(
          "flex w-full min-w-0 cursor-pointer items-center gap-3 rounded-md px-2 py-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:py-2.5",
          selected ? "bg-surface-selected" : "hover:bg-state-hover",
        )}
      >
        <Author login={row.prAuthor} reviewed={row.reviewed} className="size-7" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-3">
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-sm leading-5",
                row.reviewed ? "text-muted-foreground" : "font-medium",
              )}
              title={title}
            >
              {title}
            </span>
            {row.findingCount ? (
              <span
                className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground tabular-nums"
                title={findingsLabel(row)}
              >
                {row.topPriority !== null && row.topPriority < 2 ? (
                  <PriorityGlyph priority={row.topPriority} />
                ) : null}
                <span aria-hidden>{row.findingCount}</span>
                <span className="sr-only">{findingsLabel(row)}</span>
              </span>
            ) : null}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-xs leading-4 text-muted-foreground">
            <span
              className="truncate"
              title={row.prAuthor ? `${row.repo} by ${row.prAuthor}` : row.repo}
            >
              {repoName(row.repo)}
            </span>
            <span className="shrink-0 tabular-nums">#{row.prNumber}</span>
            {row.mode === "shadow" ? (
              <span
                className="shrink-0 text-timeline-accent"
                title="Shadow review, not posted to GitHub"
              >
                Shadow
              </span>
            ) : null}
            {row.reviewed ? <span className="sr-only">Reviewed</span> : null}
            <time
              title={date.toLocaleString()}
              dateTime={date.toISOString()}
              className="ml-auto shrink-0 pl-1.5 whitespace-nowrap tabular-nums"
            >
              {age}
            </time>
          </span>
        </span>
      </button>
    </li>
  );
});

function QueueSkeleton() {
  return (
    <DelayedLoading>
      <div className="flex flex-col p-1.5" aria-label="Loading reviews" aria-busy>
        {[72, 56, 84, 64, 76, 48].map((width) => (
          <div key={width} className="flex h-13.5 items-center gap-3 px-2">
            <Skeleton className="size-7 rounded-full" />
            <div className="flex flex-1 flex-col gap-2">
              <Skeleton className="h-3" style={{ width: `${width}%` }} />
              <Skeleton className="h-2.5 w-2/5" />
            </div>
          </div>
        ))}
      </div>
    </DelayedLoading>
  );
}

function NoReviews({ filtered, clear }: { filtered: boolean; clear: () => void }) {
  return (
    <Empty size="sm" className="h-full">
      <EmptyHeader>
        <EmptyTitle>{filtered ? "No matching reviews" : "No reviews yet"}</EmptyTitle>
        <EmptyDescription>
          {filtered
            ? "Try a different search or clear the filters."
            : "Posted and shadow pull request reviews appear here when SlopCop finishes."}
        </EmptyDescription>
      </EmptyHeader>
      {filtered ? (
        <Button
          size="sm"
          variant="outline"
          className="max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={clear}
        >
          Clear filters
        </Button>
      ) : null}
    </Empty>
  );
}

function Pagination({
  page,
  shown,
  data,
  open,
}: {
  page: number;
  /** The page `data` is, which trails `page` while the next one loads. */
  shown: number;
  data: ReviewPage;
  open: (page: number) => void;
}) {
  const from = shown * PAGE_SIZE;
  const { length } = data.rows;
  return (
    <div className="flex h-10 shrink-0 items-center border-t border-border pr-1.5 pl-3 max-md:h-12 pointer-coarse:h-12">
      <span className="mr-auto truncate text-xs text-muted-foreground tabular-nums">
        {length
          ? `${from + 1}–${from + length} of ${data.total.toLocaleString()}`
          : `${data.total} reviews`}
      </span>
      <Button
        variant="ghost"
        tone="muted"
        size="icon-sm"
        className={ICON_BUTTON}
        aria-label="Previous page"
        disabled={!page}
        onClick={() => open(page - 1)}
      >
        <Icon name="ChevronLeft" aria-hidden />
      </Button>
      <Button
        variant="ghost"
        tone="muted"
        size="icon-sm"
        className={ICON_BUTTON}
        aria-label="Next page"
        disabled={!data.next}
        onClick={() => open(page + 1)}
      >
        <Icon name="ChevronRight" aria-hidden />
      </Button>
    </div>
  );
}

function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

/** The last loaded rows stay up while the next ones load, so a filter or page change never
 * blanks the list. An earlier "no reviews" does not, nor do another filter's rows once the
 * read has failed. `place` changes with what is shown, and a new place starts at its top. */
function useLatestPage({ data, error }: ReturnType<typeof useReviews>, params: ReviewSearch) {
  const [latest, setLatest] = useState({ page: data, place: params });
  if (data && data !== latest.page) setLatest({ page: data, place: params });
  const repos = (data ?? latest.page)?.repos;
  if (data) return { page: data, place: params, stale: false, repos };
  if (error || !latest.page?.rows.length)
    return { page: undefined, place: params, stale: false, repos };
  return { ...latest, stale: true, repos };
}

export function ReviewQueue({
  list,
  selected,
  params,
  className,
  offline,
  search,
  open,
  change,
}: {
  list: ReturnType<typeof useReviews>;
  selected: string | null | undefined;
  params: ReviewSearch;
  className: string;
  offline: boolean;
  search: { open: boolean; focus: number; show: () => void; hide: () => void };
  open: (id: string) => void;
  change: (changes: Partial<ReviewSearch>, replace?: boolean) => void;
}) {
  const { page, place, stale, repos } = useLatestPage(list, params);
  const now = useNow();
  const filtered = Boolean(params.repo || params.query || params.filter !== "all");
  const filter: Change = (changes) => change({ ...changes, page: 0 }, true);
  return (
    <aside aria-label="Review queue" className={cn("min-h-0 min-w-0 flex-col", className)}>
      <div className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-2 max-md:h-14 pointer-coarse:h-14">
        <SlopCopViews active="reviews" />
        <div className="ml-auto flex shrink-0 items-center">
          <Hint label="Search" keys="/">
            <Button
              variant="ghost"
              tone="muted"
              size="icon-sm"
              aria-label="Search"
              aria-keyshortcuts="/"
              aria-expanded={search.open}
              className={ICON_BUTTON}
              onClick={search.show}
            >
              <Icon name="Search" aria-hidden />
            </Button>
          </Hint>
          <FilterMenu
            params={params}
            repos={repos ?? (list.error ? [] : undefined)}
            offline={offline}
            onChange={filter}
          />
        </div>
      </div>
      {search.open ? (
        <SearchField
          query={params.query}
          focus={search.focus}
          onChange={(query) => filter({ query })}
          onClose={search.hide}
        />
      ) : null}
      <ActiveFilters params={params} onChange={filter} />
      {list.error ? (
        <div
          className="flex items-center justify-between gap-2 border-b border-border px-3 py-2 text-xs text-muted-foreground"
          role="alert"
        >
          <p>{page ? "Showing saved results." : "Reviews unavailable."}</p>
          <Button
            size="xs"
            variant="outline"
            className="max-md:min-h-11 pointer-coarse:min-h-11"
            onClick={list.refetch}
          >
            Retry
          </Button>
        </div>
      ) : null}
      <div
        key={JSON.stringify(place)}
        aria-busy={stale}
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain transition-opacity duration-150 [scrollbar-width:none] aria-busy:opacity-50 aria-busy:delay-150 [&::-webkit-scrollbar]:hidden"
      >
        {page ? (
          page.rows.length ? (
            <ul className="flex min-w-0 flex-col p-1.5">
              {page.rows.map((row) => (
                <ReviewItem
                  key={row.id}
                  row={row}
                  age={shortAge(row.startedAt, now)}
                  selected={selected === row.id}
                  onOpen={open}
                />
              ))}
            </ul>
          ) : (
            <NoReviews
              filtered={filtered}
              clear={() => {
                search.hide();
                change({ repo: null, query: "", filter: "all", page: 0 }, true);
              }}
            />
          )
        ) : list.error ? null : (
          <QueueSkeleton />
        )}
      </div>
      {page && page.total > 0 ? (
        <Pagination
          page={params.page}
          shown={place.page}
          data={page}
          open={(next) => change({ page: next })}
        />
      ) : null}
    </aside>
  );
}
