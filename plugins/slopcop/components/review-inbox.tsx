import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import {
  experimental_useRpcQuery as useRpcQuery,
  useBbNavigate,
  useRealtimeConnectionState,
} from "@get-bb/plugin-sdk/app";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@bb-plugins/ui/empty";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { isImeComposing } from "@bb-plugins/ui/lib/ime-keyboard";
import { observeSharedResize } from "@bb-plugins/ui/lib/shared-resize-observer";
import { cn } from "@bb-plugins/ui/utils";
import { TooltipProvider } from "@bb-plugins/ui/tooltip";
import { feedbackContract, filters, PAGE_SIZE, type ReviewSearch } from "../lib/feedback-contract";
import { ReviewQueue, useReviews } from "./review-queue";
import { ReaderPlaceholder, ReviewReader } from "./review-reader";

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

function navigation(
  data: ReturnType<typeof useReviews>["data"],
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
    data && index >= 0 ? { at: params.page * PAGE_SIZE + index + 1, total: data.total } : null;
  return { openPrevious, openNext, afterSave, position, neighbors: [next, previous] };
}

function stepThroughReviews(
  event: KeyboardEvent,
  { openNext, openPrevious }: ReturnType<typeof navigation>,
  openSearch: (() => void) | null,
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
  const action =
    event.key === "/"
      ? openSearch
      : event.key === "j"
        ? openNext
        : event.key === "k"
          ? openPrevious
          : null;
  if (!action) return;
  event.preventDefault();
  event.stopPropagation();
  action();
}

/** Loads the review on either side, so stepping with J and K shows it at once. */
function Prefetch({ runId }: { runId: string }) {
  useRpcQuery({ contract: feedbackContract, method: "reviewDetail", input: { runId } });
  return null;
}

const SPLIT_WIDTH = 860;
// The rail's 14rem beside a column that keeps the feedback bar on one row.
const RAIL_WIDTH = 770;

/** Which columns fit: the queue beside the reader, then the properties rail beside that. */
function useColumns(root: React.RefObject<HTMLElement | null>) {
  const compact = useIsCompactViewport();
  // Wait for the actual pane width before selecting a review in a desktop split.
  const [columns, setColumns] = useState(() => {
    const measured = typeof ResizeObserver === "undefined";
    return { measured, split: measured && !compact, rail: false };
  });
  useEffect(() => {
    if (!root.current || typeof ResizeObserver === "undefined") return;
    return observeSharedResize(root.current, {
      read: (entry) => entry?.contentRect.width,
      write: (width) => {
        if (!width) return;
        const split = width >= SPLIT_WIDTH;
        // The queue takes 28% of the pane, from 20rem to 23rem.
        const queue = split ? Math.min(368, Math.max(320, width * 0.28)) : 0;
        const rail = width - queue >= RAIL_WIDTH;
        setColumns((now) =>
          now.measured && now.split === split && now.rail === rail
            ? now
            : { measured: true, split, rail },
        );
      },
    });
  }, [root]);
  return columns;
}

function useSearchField(query: string) {
  const [state, setState] = useState({ open: false, focus: 0 });
  const show = useCallback(() => setState(({ focus }) => ({ open: true, focus: focus + 1 })), []);
  const hide = useCallback(() => setState({ open: false, focus: 0 }), []);
  return { open: state.open || Boolean(query), focus: state.focus, show, hide };
}

function queueLayout(split: boolean, shown: boolean) {
  if (!shown) return "hidden";
  return split ? "flex w-[clamp(20rem,28%,23rem)] shrink-0 border-r border-border" : "flex flex-1";
}

function NothingSelected() {
  return (
    <Empty size="sm">
      <EmptyHeader>
        <EmptyTitle>No review selected</EmptyTitle>
        <EmptyDescription>
          Rate a review or leave a note on a finding. Only you can see your feedback in BB.
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}

function ConnectionNotice({ online }: { online: boolean }) {
  return (
    <output className="bg-surface-attention px-4 py-2 text-xs text-warning-text">
      {online ? "Reconnecting to BB." : "You’re offline."} Your edits stay in this tab.
    </output>
  );
}

/** The queue the URL names, the review open from it, and how to move through both. */
function useInbox(subPath: string, search: string, split: boolean) {
  const navigate = useBbNavigate();
  const params = useMemo(() => readSearch(search), [search]);
  const list = useReviews(params);
  const rows = list.data?.rows ?? [];
  const requested = subPath.split("/")[1] || null;
  const selected = requested ?? (split ? rows[0]?.id : null);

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
  const open = useCallback((runId: string) => go(runId), [go]);
  // Beside the reader, filtering and paging the queue leave the open review alone.
  const kept = split ? requested : null;
  const change = useCallback(
    (changes: Partial<ReviewSearch>, replace?: boolean) => go(kept, changes, replace),
    [go, kept],
  );

  // Anchor the first selection to its URL, even if a new review arrives while reading.
  useEffect(() => {
    if (!requested && selected) go(selected, {}, true);
  }, [selected, requested, go]);

  const index = rows.findIndex((row) => row.id === selected);
  const steps = navigation(list.data, index, params, go);
  return { params, list, requested, selected, steps, open, change, close: () => go(null) };
}

export default function ReviewInbox({ subPath, search }: { subPath: string; search: string }) {
  const root = useRef<HTMLElement>(null);
  const { measured, split, rail } = useColumns(root);
  const online = useSyncExternalStore(subscribeOnline, () => navigator.onLine);
  const connection = useRealtimeConnectionState();
  const offline = connection !== "connected" || !online;
  const { params, list, requested, selected, steps, open, change, close } = useInbox(
    subPath,
    search,
    split,
  );
  const field = useSearchField(params.query);

  // Changing reviews unmounts the previous toolbar. Keep its keyboard
  // commands in the panel without taking focus away from search or notes.
  useEffect(() => {
    if (selected && document.activeElement === document.body)
      root.current?.focus({ preventScroll: true });
  }, [selected]);

  const showList = split || !requested;
  return (
    <TooltipProvider delayDuration={400}>
      <section
        ref={root}
        tabIndex={-1}
        data-review-inbox
        className="flex h-full min-h-0 min-w-0 flex-col outline-none"
        onKeyDownCapture={(event) => stepThroughReviews(event, steps, showList ? field.show : null)}
        aria-label="SlopCop review inbox"
      >
        {/* The first connection is still being made at "connecting", so nothing was lost. */}
        {!online || connection === "reconnecting" ? <ConnectionNotice online={online} /> : null}
        {/* The first frame has no pane width yet, so its columns would jump. */}
        <div className={cn("flex min-h-0 flex-1", !measured && "invisible")}>
          <ReviewQueue
            list={list}
            selected={selected}
            params={params}
            offline={offline}
            search={field}
            open={open}
            change={change}
            className={queueLayout(split, showList)}
          />
          {selected ? (
            <ReviewReader
              key={selected}
              runId={selected}
              offline={offline}
              rail={rail}
              position={steps.position}
              previous={steps.openPrevious}
              next={steps.openNext}
              afterSave={steps.afterSave}
              back={split ? null : close}
            />
          ) : split && list.data ? (
            <NothingSelected />
          ) : split && !list.error ? (
            <ReaderPlaceholder />
          ) : null}
        </div>
        {selected
          ? steps.neighbors.map((id) => (id ? <Prefetch key={id} runId={id} /> : null))
          : null}
      </section>
    </TooltipProvider>
  );
}
