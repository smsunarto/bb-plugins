import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import {
  experimental_saveFile as saveFile,
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  useRealtimeConnectionState,
  useRpc,
  type PluginRpcResult,
} from "@get-bb/plugin-sdk/app";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle, EmptyDescription } from "@bb-plugins/ui/empty";
import { FieldLabel } from "@bb-plugins/ui/field";
import { Icon } from "@bb-plugins/ui/icon";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { InputGroup, InputGroupInput, InputGroupAddon } from "@bb-plugins/ui/input-group";
import { Kbd } from "@bb-plugins/ui/kbd";
import { isImeComposing } from "@bb-plugins/ui/lib/ime-keyboard";
import { observeSharedResize } from "@bb-plugins/ui/lib/shared-resize-observer";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import { cn } from "@bb-plugins/ui/utils";
import { toast } from "sonner";
import {
  feedbackContract,
  filters,
  PAGE_SIZE,
  type ReviewRow,
  type ReviewSearch,
} from "../lib/feedback-contract";
import { ReviewReader } from "./review-reader";
import { SlopCopViews } from "./views";

const FILTER_LABEL = { all: "All reviews", pending: "Needs feedback", reviewed: "Reviewed" };

// The browser may stop sending requests before BB notices its socket dropping.
function subscribeOnline(changed: () => void) {
  window.addEventListener("offline", changed);
  window.addEventListener("online", changed);
  return () => {
    window.removeEventListener("offline", changed);
    window.removeEventListener("online", changed);
  };
}

function readSearch(search: string): ReviewSearch {
  const params = new URLSearchParams(search);
  const page = Number(params.get("page"));
  return {
    repo: params.get("repo")?.slice(0, 200) || null,
    query: params.get("q")?.slice(0, 200) ?? "",
    filter: filters.safeParse(params.get("filter")).data ?? "all",
    page: Number.isInteger(page) && page >= 0 && page <= 100000 ? page : 0,
  };
}

function searchString({ repo, query, filter, page }: ReviewSearch) {
  const params = new URLSearchParams();
  if (repo) params.set("repo", repo);
  if (query) params.set("q", query);
  if (filter !== "all") params.set("filter", filter);
  if (page) params.set("page", String(page));
  return params.toString();
}

function ExportFeedback({ offline }: { offline: boolean }) {
  const rpc = useRpc<typeof feedbackContract>();
  const [busy, setBusy] = useState(false);
  async function download() {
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
  return (
    <Button
      variant="ghost"
      tone="muted"
      size="sm"
      disabled={busy || offline}
      onClick={download}
      aria-label="Export feedback"
      className="max-md:min-h-11 pointer-coarse:min-h-11"
    >
      {busy ? <Spinner /> : <Icon name="Download" data-icon="inline-start" aria-hidden />}
      Export
    </Button>
  );
}

function FilterBar({
  params,
  repos,
  onChange,
}: {
  params: ReviewSearch;
  repos: string[];
  onChange: (changes: Partial<ReviewSearch>) => void;
}) {
  const searchId = useId();
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (input.current) input.current.value = params.query;
    return () => clearTimeout(timer.current);
  }, [params.query]);
  function change(changes: Partial<ReviewSearch>) {
    clearTimeout(timer.current);
    onChange({ query: input.current?.value ?? "", ...changes });
  }
  return (
    <div className="flex shrink-0 flex-col gap-2 border-b border-border p-3">
      <FieldLabel className="sr-only" htmlFor={searchId}>
        Search reviews
      </FieldLabel>
      <InputGroup>
        <InputGroupAddon>
          <Icon name="Search" aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          id={searchId}
          aria-keyshortcuts="/"
          placeholder="Search PRs, authors, or rules…"
          onKeyDown={(event) => {
            if (event.key !== "Escape" || isImeComposing(event)) return;
            event.preventDefault();
            event.stopPropagation();
            if (event.currentTarget.value) {
              event.currentTarget.value = "";
              change({ query: "" });
            } else event.currentTarget.closest("section")?.focus({ preventScroll: true });
          }}
          maxLength={200}
          ref={input}
          defaultValue={params.query}
          onChange={() => {
            clearTimeout(timer.current);
            timer.current = setTimeout(() => change({}), 220);
          }}
        />
        <InputGroupAddon align="inline-end" className="max-md:hidden pointer-coarse:hidden">
          <Kbd>/</Kbd>
        </InputGroupAddon>
      </InputGroup>
      <div className="grid min-w-0 grid-cols-2 gap-2">
        <Select
          value={params.repo ?? "all"}
          onValueChange={(repo) => change({ repo: repo === "all" ? null : repo })}
        >
          <SelectTrigger aria-label="Repository" className="h-8 min-w-0 max-w-full">
            <SelectValue>{params.repo?.split("/").pop() ?? "All repositories"}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              <SelectItem value="all">All repositories</SelectItem>
              {repos.map((repo) => (
                <SelectItem key={repo} value={repo}>
                  {repo}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
        <Select
          value={params.filter}
          onValueChange={(filter) => change({ filter: filters.parse(filter) })}
        >
          <SelectTrigger aria-label="Feedback status" className="h-8 min-w-0 max-w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectGroup>
              {filters.options.map((value) => (
                <SelectItem key={value} value={value}>
                  {FILTER_LABEL[value]}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}

const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
const shortTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function ReviewItem({
  row,
  selected,
  onOpen,
}: {
  row: ReviewRow;
  selected: boolean;
  onOpen: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const date = new Date(row.startedAt);
  const [today] = useState(() => new Date().toDateString());
  const title = row.prTitle || `Pull request #${row.prNumber}`;
  return (
    <li>
      <button
        ref={ref}
        type="button"
        onClick={onOpen}
        aria-current={selected ? "true" : undefined}
        className={cn(
          "flex w-full min-w-0 cursor-pointer flex-col gap-1 rounded-md px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring",
          selected ? "bg-surface-selected" : "hover:bg-state-hover",
        )}
      >
        <span className="flex w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Icon
            name={row.reviewed ? "CircleCheck" : "GitPullRequest"}
            className={cn(
              "size-3.5 shrink-0",
              row.reviewed ? "text-success-foreground" : selected && "text-primary",
            )}
            aria-hidden
          />
          <span className="truncate" title={row.repo}>
            {row.repo.split("/").pop()}
          </span>
          <span className="shrink-0 tabular-nums">#{row.prNumber}</span>
          <time
            title={date.toLocaleString()}
            dateTime={date.toISOString()}
            className="ml-auto shrink-0 whitespace-nowrap tabular-nums"
          >
            {(date.toDateString() === today ? shortTime : shortDate).format(date)}
          </time>
        </span>
        <span className="w-full truncate text-sm font-medium" title={title}>
          {title}
        </span>
        <span className="flex w-full min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="truncate" title={row.prAuthor || row.ruleName}>
            {row.prAuthor ? `@${row.prAuthor}` : row.ruleName}
          </span>
          {row.findingCount ? (
            <span className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap">
              <span aria-hidden>·</span>
              {row.findingCount === 1 ? "1 finding" : `${row.findingCount} findings`}
            </span>
          ) : null}
          {row.mode === "shadow" ? (
            <Badge size="sm" variant="info">
              Shadow
            </Badge>
          ) : null}
          {row.reviewed ? (
            <span className="ml-auto shrink-0 text-success-foreground" title="Reviewed">
              Reviewed
            </span>
          ) : null}
        </span>
      </button>
    </li>
  );
}

type ReviewPage = PluginRpcResult<typeof feedbackContract.listReviews>;

function ReviewResults({
  pending,
  rows,
  selected,
  filtered,
  open,
  clear,
}: {
  pending: boolean;
  rows: ReviewRow[];
  selected: string | null | undefined;
  filtered: boolean;
  open: (id: string) => void;
  clear: () => void;
}) {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {pending ? (
        <div className="flex flex-col gap-2" aria-label="Loading reviews" aria-busy>
          {[1, 2, 3, 4].map((i) => (
            <Skeleton key={i} className="h-20" />
          ))}
        </div>
      ) : null}
      {!pending && !rows.length ? (
        <Empty size="sm">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Icon name="GitPullRequest" aria-hidden />
            </EmptyMedia>
            <EmptyTitle>{filtered ? "No matching reviews" : "No reviews yet"}</EmptyTitle>
            <EmptyDescription>
              {filtered
                ? "Try a different search or clear the filters."
                : "Posted and shadow pull request reviews appear here when SlopCop finishes."}
            </EmptyDescription>
          </EmptyHeader>
          {filtered ? (
            <Button size="sm" variant="outline" onClick={clear}>
              Clear filters
            </Button>
          ) : null}
        </Empty>
      ) : (
        <ul className="flex min-w-0 flex-col gap-0.5">
          {rows.map((row) => (
            <ReviewItem
              row={row}
              key={row.id}
              selected={selected === row.id}
              onOpen={() => open(row.id)}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

function Pagination({
  page,
  data,
  open,
}: {
  page: number;
  data: ReviewPage;
  open: (page: number) => void;
}) {
  const { rows } = data;
  const from = page * PAGE_SIZE;
  return (
    <div className="flex shrink-0 items-center gap-1 border-t border-border px-3 py-2">
      <span className="mr-auto truncate text-xs text-muted-foreground tabular-nums">
        {rows.length
          ? `${from + 1}–${from + rows.length} of ${data.total.toLocaleString()}`
          : `${data.total} reviews`}
      </span>
      <Button
        variant="ghost"
        size="icon-sm"
        className="max-md:size-11 pointer-coarse:size-11"
        aria-label="Previous page"
        disabled={!page}
        onClick={() => open(page - 1)}
      >
        <Icon name="ChevronLeft" aria-hidden />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        className="max-md:size-11 pointer-coarse:size-11"
        aria-label="Next page"
        disabled={!data.next}
        onClick={() => open(page + 1)}
      >
        <Icon name="ChevronRight" aria-hidden />
      </Button>
    </div>
  );
}

function navigation(
  data: ReviewPage | undefined,
  index: number,
  params: ReviewSearch,
  go: (id: string, changes: Partial<ReviewSearch>) => void,
) {
  const rows = data?.rows ?? [];
  const previous = rows[index - 1]?.id ?? (index === 0 ? data?.previous : null);
  const next = rows[index + 1]?.id ?? data?.next;
  const openPrevious = previous
    ? () => go(previous, { page: index === 0 ? params.page - 1 : params.page })
    : null;
  const openNext = next
    ? () => go(next, { page: rows[index + 1] ? params.page : params.page + 1 })
    : null;
  // Saving removes the current row from Needs feedback. Its successor
  // moves into the same slot even if it was on the following page.
  const afterSave = next && params.filter === "pending" ? () => go(next, {}) : openNext;
  const position =
    data && index >= 0
      ? `${params.page * PAGE_SIZE + index + 1} of ${data.total.toLocaleString()}`
      : null;
  return { openPrevious, openNext, afterSave, position };
}

function stepThroughReviews(
  event: KeyboardEvent,
  { openNext, openPrevious }: ReturnType<typeof navigation>,
  showList: boolean,
) {
  if (
    event.defaultPrevented ||
    isImeComposing(event) ||
    event.metaKey ||
    event.altKey ||
    event.ctrlKey ||
    event.shiftKey ||
    !(event.target instanceof HTMLElement) ||
    !event.currentTarget.contains(event.target) ||
    event.target.closest("textarea, input, [contenteditable], [role=combobox], [role=listbox]")
  )
    return;
  if (showList && event.key === "/") {
    const search = event.currentTarget.querySelector<HTMLInputElement>(
      'aside input[type="search"]',
    );
    if (search) {
      event.stopPropagation();
      event.preventDefault();
      search.focus();
      search.select();
    }
    return;
  }
  const action = event.key === "j" ? openNext : event.key === "k" ? openPrevious : null;
  if (!action) return;
  event.preventDefault();
  event.stopPropagation();
  action();
}

function useReviews(params: ReviewSearch) {
  return useRpcQuery({ contract: feedbackContract, method: "listReviews", input: params });
}

function ReviewQueue({
  list,
  selected,
  params,
  showList,
  split,
  offline,
  go,
}: {
  list: ReturnType<typeof useReviews>;
  selected: string | null | undefined;
  params: ReviewSearch;
  showList: boolean;
  split: boolean;
  offline: boolean;
  go: (id: string | null, changes?: Partial<ReviewSearch>, replace?: boolean) => void;
}) {
  const data = list.data;
  const rows = data?.rows ?? [];
  const filtered = Boolean(searchString(params));
  return (
    <aside
      aria-label="Review queue"
      className={cn(
        "min-h-0 min-w-0 flex-col",
        showList ? "flex" : "hidden",
        split
          ? "w-[clamp(20rem,28%,23rem)] shrink-0 border-r border-border bg-sidebar/40"
          : "flex-1",
      )}
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2">
        <SlopCopViews active="reviews" />
        <ExportFeedback offline={offline} />
      </div>
      <FilterBar
        params={params}
        repos={data?.repos ?? []}
        onChange={(changes) => go(null, { ...changes, page: 0 }, true)}
      />
      {list.error ? (
        <div className="flex items-center justify-between gap-2 px-3 py-2 text-sm" role="alert">
          <p>{data ? "Showing saved results." : "Reviews unavailable."}</p>
          <Button size="sm" variant="outline" onClick={list.refetch}>
            Retry
          </Button>
        </div>
      ) : null}
      {data || !list.error ? (
        <ReviewResults
          key={searchString(params)}
          pending={!data}
          rows={rows}
          filtered={filtered}
          selected={selected}
          clear={() => go(null, readSearch(""), true)}
          open={go}
        />
      ) : null}
      {data && data.total > 0 ? (
        <Pagination page={params.page} data={data} open={(page) => go(null, { page })} />
      ) : null}
    </aside>
  );
}

function useSplitLayout(root: React.RefObject<HTMLElement | null>) {
  const compact = useIsCompactViewport();
  // Wait for the actual pane width before selecting a review in a desktop split.
  const [split, setSplit] = useState(() => !compact && typeof ResizeObserver === "undefined");
  useEffect(() => {
    if (!root.current || typeof ResizeObserver === "undefined") return;
    return observeSharedResize(root.current, {
      read: (entry) => entry?.contentRect.width,
      write: (width) => {
        if (width) setSplit(width >= 860);
      },
    });
  }, [root]);
  return split;
}

function ConnectionNotice({ online }: { online: boolean }) {
  return (
    <output className="bg-surface-attention px-4 py-2 text-sm text-warning-text">
      {online ? "Reconnecting to BB." : "You’re offline."} Your edits stay in this tab.
    </output>
  );
}

export default function ReviewInbox({ subPath, search }: { subPath: string; search: string }) {
  const navigate = useBbNavigate();
  const params = useMemo(() => readSearch(search), [search]);
  const root = useRef<HTMLElement>(null);
  const split = useSplitLayout(root);
  const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine);
  const offline = useRealtimeConnectionState() !== "connected" || !online;
  const list = useReviews(params);
  const data = list.data;
  const rows = data?.rows ?? [];
  const requested = subPath.split("/")[1] || null;
  const selected = requested ?? (split ? rows[0]?.id : null);
  const index = rows.findIndex((row) => row.id === selected);

  const go = useCallback(
    (runId: string | null, changes: Partial<ReviewSearch> = {}, replace = false) => {
      navigate.toPluginPanel("slopcop", {
        subPath: runId ? `reviews/${runId}` : "reviews",
        experimental_search: searchString({ ...params, ...changes }),
        replace,
      });
    },
    [navigate, params],
  );

  // Anchor the first selection to its URL, even if a new review arrives while reading.
  useEffect(() => {
    if (!requested && selected) go(selected, {}, true);
  }, [selected, requested, go]);

  // Changing reviews unmounts the previous toolbar. Keep its keyboard
  // commands in the panel without taking focus away from search or notes.
  useEffect(() => {
    if (selected && document.activeElement === document.body)
      root.current?.focus({ preventScroll: true });
  }, [selected]);

  const steps = navigation(data, index, params, go);
  const showList = split || !requested;
  return (
    <section
      ref={root}
      tabIndex={-1}
      className="flex h-full min-h-0 min-w-0 flex-col outline-none"
      onKeyDownCapture={(event) => stepThroughReviews(event, steps, showList)}
      aria-label="SlopCop review inbox"
    >
      {offline ? <ConnectionNotice online={online} /> : null}
      <div className="flex min-h-0 flex-1">
        <ReviewQueue
          list={list}
          selected={selected}
          params={params}
          go={go}
          showList={showList}
          split={split}
          offline={offline}
        />
        {selected ? (
          <ReviewReader
            key={selected}
            runId={selected}
            offline={offline}
            position={steps.position}
            previous={steps.openPrevious}
            next={steps.openNext}
            afterSave={steps.afterSave}
            back={split ? null : () => go(null)}
          />
        ) : split && rows.length === 0 && data ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Icon name="MessageSquare" aria-hidden />
              </EmptyMedia>
              <EmptyTitle>Review feedback</EmptyTitle>
              <EmptyDescription>
                Rate a review or leave a note on a finding. Only you can see your feedback in BB.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}
      </div>
    </section>
  );
}
