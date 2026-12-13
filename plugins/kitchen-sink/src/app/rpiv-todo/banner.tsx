// Adapted from ZhenHuangLab/bb-rpiv-todo-renderer (MIT); see LICENSE.
import {
  useComposer,
  type PluginComposerScope,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  useSettings,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { replaceEqualDeep } from "@tanstack/react-query";
import { memo, useCallback, useEffect, useId, useRef, useState } from "react";
import {
  rpivTodoContract,
  RPIV_TODO_CHANNEL,
  RPIV_TODO_EXPAND_SETTING,
  todoSignalSchema,
  type TodoSnapshot,
} from "../../shared/rpiv-todo.ts";
import { surface } from "@bb-plugins/ui/surface";
import { Button } from "@bb-plugins/ui/button";
import { usePointerCoarse } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { Item } from "@bb-plugins/ui/item";
import { Spinner } from "@bb-plugins/ui/spinner";
import { CheckIcon, ChevronDownIcon, ListTodoIcon, SquareIcon } from "./icons.tsx";
import { createRefreshScheduler, type RefreshScheduler } from "./refresh-scheduler.ts";
import type { TodoItem } from "../../shared/rpiv-todo-types.ts";

const STATUS_ORDER = { in_progress: 0, pending: 1, completed: 2 } as const;
/** Idle threads with no visible tasks stop retrying a failed load after this many tries. */
const MAX_EMPTY_RETRIES = 4;

/** Side chats are `ThreadChat` composers, which report their own thread. */
function threadIdFromScope(scope: PluginComposerScope): string | null {
  return scope.kind === "thread" || scope.kind === "queued-message" ? scope.threadId : null;
}

function StatusGlyph({ status }: { status: TodoItem["status"] }) {
  if (status === "completed") {
    return <CheckIcon className="rpiv-todo-icon text-muted-foreground" />;
  }
  if (status === "in_progress") {
    // Foreground, as the in-progress row's text is, whatever ink a row button gives it. It
    // takes the other glyphs' size and no margin, so it sits where they do in a row.
    return <Spinner className="rpiv-todo-icon text-foreground" />;
  }
  return <SquareIcon className="rpiv-todo-icon text-muted-foreground" />;
}

function useScrollHint(listEl: HTMLUListElement | null, enabled: boolean) {
  const [canScrollDown, setCanScrollDown] = useState(false);

  const sync = useCallback(() => {
    if (!listEl || !enabled) {
      setCanScrollDown(false);
      return;
    }
    setCanScrollDown(listEl.scrollTop + listEl.clientHeight < listEl.scrollHeight - 2);
  }, [listEl, enabled]);

  useEffect(() => {
    if (!listEl || !enabled || typeof ResizeObserver === "undefined") return;
    // A new observer reports the list's size once, which measures it on mount.
    const observer = new ResizeObserver(sync);
    observer.observe(listEl);
    return () => observer.disconnect();
  }, [listEl, enabled, sync]);

  return { canScrollDown: enabled && canScrollDown, sync };
}

function CoarseTodoRow({ item, onExpandChange }: { item: TodoItem; onExpandChange?: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const primaryRef = useRef<HTMLSpanElement>(null);
  const secondaryRef = useRef<HTMLSpanElement>(null);
  const observer = useRef<ResizeObserver | null>(null);
  const active = item.status === "in_progress";
  const current = active && item.activeForm ? item.activeForm : null;
  const canToggle = truncated || expanded;

  // One observer for the row's life.
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const overflows = (span: HTMLSpanElement | null) =>
      span !== null && span.scrollWidth > span.clientWidth + 1;
    const rows = new ResizeObserver(() =>
      setTruncated(overflows(primaryRef.current) || overflows(secondaryRef.current)),
    );
    observer.current = rows;
    return () => {
      rows.disconnect();
      observer.current = null;
    };
  }, []);

  // Observing a span reports it once, so new text re-measures even when no size changes. The
  // spans are new nodes when the row turns into a button or back. An open row isn't measured.
  const measured = expanded ? null : `${canToggle}\0${item.text}\0${current ?? ""}`;
  useEffect(() => {
    const rows = observer.current;
    if (!rows) return;
    rows.disconnect();
    if (measured === null) return;
    if (primaryRef.current) rows.observe(primaryRef.current);
    if (secondaryRef.current) rows.observe(secondaryRef.current);
  }, [measured]);

  const wrapClass = expanded ? "whitespace-normal break-words" : "truncate";
  // One geometry for both forms, so a row that starts or stops truncating keeps its place.
  const rowClass = `h-auto min-h-11 w-full min-w-0 justify-start gap-2 rounded-sm border-0 px-0 py-1 text-left text-xs font-normal ${
    expanded ? "items-start whitespace-normal" : "items-center"
  }`;
  const content = (
    <>
      <StatusGlyph status={item.status} />
      <span
        className={`min-w-0 flex-1 text-left text-xs ${active ? "text-foreground" : "text-muted-foreground"}`}
      >
        <span ref={primaryRef} className={`block ${wrapClass}`}>
          #{item.id} {item.text}
        </span>
        {current ? (
          <span ref={secondaryRef} className={`mt-1 block text-muted-foreground ${wrapClass}`}>
            {current}
          </span>
        ) : null}
      </span>
      {canToggle ? (
        <ChevronDownIcon
          className={`rpiv-todo-icon rpiv-todo-chevron shrink-0 text-muted-foreground${
            expanded ? " rpiv-todo-chevron-open mt-0.5" : ""
          }`}
        />
      ) : null}
    </>
  );
  return (
    <Item asChild size="inline" className="min-w-0 gap-0 py-0">
      <li>
        {canToggle ? (
          <Button
            type="button"
            variant="plain"
            size="sm"
            aria-expanded={expanded}
            {...KEEP_COMPOSER_FOCUS}
            onClick={() => {
              setExpanded((open) => !open);
              if (onExpandChange) requestAnimationFrame(onExpandChange);
            }}
            className={`${rowClass} cursor-pointer`}
          >
            {content}
          </Button>
        ) : (
          // A row that fits has nothing to reveal, so it is not a control, nor takes a control's
          // ink or hover. Cancelling pointerdown keeps focus in the composer without blocking touch scroll.
          <div {...KEEP_COMPOSER_FOCUS} className={`flex select-none ${rowClass} cursor-default`}>
            {content}
          </div>
        )}
      </li>
    </Item>
  );
}

const TodoRow = memo(function TodoRow({
  item,
  isCoarse,
  onExpandChange,
}: {
  item: TodoItem;
  isCoarse: boolean;
  onExpandChange?: () => void;
}) {
  if (isCoarse) return <CoarseTodoRow item={item} onExpandChange={onExpandChange} />;
  const active = item.status === "in_progress";
  const current = active && item.activeForm ? item.activeForm : null;
  const title = current ? `${item.text} — ${current}` : item.text;
  return (
    <Item asChild size="inline" className="min-w-0 items-start gap-2">
      <li>
        <StatusGlyph status={item.status} />
        <span
          className={`min-w-0 flex-1 text-left text-xs ${active ? "text-foreground" : "text-muted-foreground"}`}
          title={title}
        >
          <span className="block truncate">
            #{item.id} {item.text}
          </span>
          {current ? (
            <span className="mt-1 block truncate text-muted-foreground">{current}</span>
          ) : null}
        </span>
      </li>
    </Item>
  );
});

function TodoList({ items, expanded }: { items: readonly TodoItem[]; expanded: boolean }) {
  const isCoarse = usePointerCoarse();
  const [listEl, setListEl] = useState<HTMLUListElement | null>(null);
  const { canScrollDown, sync: syncScrollHint } = useScrollHint(listEl, isCoarse && expanded);

  return (
    <div className="overflow-hidden bg-popover">
      <ul
        ref={isCoarse ? setListEl : undefined}
        onScroll={isCoarse ? syncScrollHint : undefined}
        className="flex max-h-40 flex-col gap-1 overflow-y-auto px-3 pb-2 pt-2"
      >
        {items.map((item) => (
          <TodoRow
            key={item.id}
            item={item}
            isCoarse={isCoarse}
            onExpandChange={isCoarse ? syncScrollHint : undefined}
          />
        ))}
      </ul>
      {canScrollDown ? (
        <div aria-hidden="true" className="rpiv-todo-scroll-cue">
          <ChevronDownIcon className="size-3 text-muted-foreground/70" />
        </div>
      ) : null}
    </div>
  );
}

const snapshots = new Map<string, TodoSnapshot>();

const cancelPress = (event: { preventDefault(): void }) => event.preventDefault();
/**
 * The banner sits above the composer and its controls leave the user typing:
 * cancelling the press keeps focus, and a phone's keyboard, in the prompt
 * editor. The action stays on click, and keyboard activation is unchanged.
 */
const KEEP_COMPOSER_FOCUS = { onPointerDown: cancelPress, onMouseDown: cancelPress };

/** The banner header's counts, the in-progress label, and the toggle's accessible summary. */
function todoSummary(sorted: readonly TodoItem[]) {
  const completed = sorted.filter((item) => item.status === "completed").length;
  const current = sorted.find((item) => item.status === "in_progress");
  const currentLabel = current ? current.activeForm || current.text : null;
  const total = `${completed} of ${sorted.length}`;
  return {
    counts: `${completed}/${sorted.length} complete`,
    currentLabel,
    aria: currentLabel
      ? `${total} items complete, now ${currentLabel}`
      : `${total} ${sorted.length === 1 ? "item" : "items"} complete`,
  };
}

/** A failed refresh with Retry, or a note while older task history pages in. */
function TodoNotice({
  error,
  truncated,
  onRetry,
}: {
  error: boolean;
  truncated: boolean;
  onRetry: () => void;
}) {
  if (!error && !truncated) return null;
  return (
    <output className="rpiv-todo-notice">
      {error ? (
        <>
          Could not refresh tasks
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto p-0 text-xs max-md:pointer-coarse:min-h-11 max-md:pointer-coarse:px-2"
            {...KEEP_COMPOSER_FOCUS}
            onClick={() => onRetry()}
          >
            Retry
          </Button>
        </>
      ) : (
        "Loading task history…"
      )}
    </output>
  );
}

export function TodoBanner() {
  const composer = useComposer();
  const threadId = threadIdFromScope(composer.scope);
  return threadId ? (
    <ThreadTodoBanner key={threadId} threadId={threadId} running={composer.isRunning} />
  ) : null;
}

// Draft edits update useComposer, but only thread and running changes affect the banner.
const ThreadTodoBanner = memo(function ThreadTodoBanner({
  threadId,
  running,
}: {
  threadId: string;
  running: boolean;
}) {
  const rpc = useRpc<typeof rpivTodoContract>();
  const sdk = useSdk();
  const connection = useRealtimeConnectionState();
  const { values, isLoading: settingsLoading } = useSettings();
  const expandOnEnter = values?.[RPIV_TODO_EXPAND_SETTING] !== false;
  const [snapshot, setSnapshot] = useState<TodoSnapshot | null>(
    () => snapshots.get(threadId) ?? null,
  );
  const [error, setError] = useState(false);
  const [expanded, setExpanded] = useState(expandOnEnter);
  const manuallyToggled = useRef(false);
  const rpcRef = useRef(rpc);
  useEffect(() => {
    rpcRef.current = rpc;
  }, [rpc]);
  const runningRef = useRef(running);
  const schedulerRef = useRef<RefreshScheduler | null>(null);
  const refresh = (throttle = false) => schedulerRef.current?.request({ throttle });
  const [pageVisible, setVisible] = useState(() => document.visibilityState !== "hidden");
  const id = useId();
  const toggleId = `${id}-toggle`;
  const bodyId = `${id}-body`;
  const items = snapshot?.items ?? [];

  useEffect(() => {
    const changed = () => setVisible(document.visibilityState !== "hidden");
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);

  useEffect(() => {
    if (!settingsLoading && !manuallyToggled.current) setExpanded(expandOnEnter);
  }, [settingsLoading, expandOnEnter]);

  useRealtime(RPIV_TODO_CHANNEL, (payload) => {
    const signal = todoSignalSchema.safeParse(payload);
    if (signal.success && signal.data.threadId === threadId) refresh();
  });

  useEffect(() => {
    if (connection !== "connected" || !pageVisible) return;
    return sdk.subscribe({
      event: "thread:changed",
      threadId,
      callback: (event) => {
        const eventTypes = event.metadata?.eventTypes;
        if (
          event.changes.includes("history-rewritten") ||
          eventTypes?.includes("system/operation")
        ) {
          schedulerRef.current?.request();
        } else if (
          eventTypes
            ? eventTypes.includes("item/completed")
            : event.changes.includes("events-appended")
        ) {
          // A completed tool call may be a `todo` call: this is how a thread
          // with no tasks yet notices new ones without polling. Throttled,
          // because a busy turn completes many tool calls.
          schedulerRef.current?.request({ throttle: true });
        }
      },
    });
  }, [sdk, threadId, connection, pageVisible]);

  /**
   * One single-flight loader per visible, connected thread. Polls only while
   * tasks are visible on a running thread (or history is still paging);
   * an empty thread waits for realtime/`thread:changed` signals instead.
   */
  useEffect(() => {
    if (connection !== "connected" || !pageVisible) return;
    let disposed = false;
    const scheduler = createRefreshScheduler({
      load: async ({ failures }) => {
        try {
          const result = await rpcRef.current.call("getRpivTodos", { threadId });
          if (disposed) return { ok: true, keepPolling: false };
          // Preserve unchanged row identities across polling and realtime refreshes.
          const next = replaceEqualDeep(snapshots.get(threadId), result);
          snapshots.delete(threadId);
          snapshots.set(threadId, next);
          if (snapshots.size > 64) {
            const oldest = snapshots.keys().next().value;
            if (oldest) snapshots.delete(oldest);
          }
          setSnapshot(next);
          setError(false);
          return {
            ok: true,
            keepPolling: result.truncated || (runningRef.current && result.items.length > 0),
          };
        } catch {
          if (disposed) return { ok: false, keepRetrying: false };
          setError(true);
          const hasVisibleTasks = (snapshots.get(threadId)?.items.length ?? 0) > 0;
          return {
            ok: false,
            keepRetrying: runningRef.current || (!hasVisibleTasks && failures < MAX_EMPTY_RETRIES),
          };
        }
      },
    });
    schedulerRef.current = scheduler;
    scheduler.request();
    return () => {
      disposed = true;
      scheduler.dispose();
      if (schedulerRef.current === scheduler) schedulerRef.current = null;
    };
  }, [threadId, connection, pageVisible]);

  // A turn starting or settling may add or finish tasks: refresh once, without
  // tearing down the loader.
  useEffect(() => {
    if (runningRef.current === running) return;
    runningRef.current = running;
    schedulerRef.current?.request();
  }, [running]);

  const sorted = [...items].sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status]);

  // Never pop up a banner while loading, paging task history, or after an error
  // with no real tasks to show. Background loading continues in useEffect until
  // real tasks arrive.
  if (sorted.length === 0) return null;

  const { counts, currentLabel, aria } = todoSummary(sorted);

  return (
    <div className="rpiv-todo-card min-h-8 overflow-hidden">
      <div className="flex items-center">
        <button
          type="button"
          id={toggleId}
          aria-expanded={expanded}
          aria-controls={bodyId}
          aria-label={`To-do list: ${aria}`}
          {...KEEP_COMPOSER_FOCUS}
          onClick={() => {
            manuallyToggled.current = true;
            setExpanded((open) => !open);
          }}
          className={`${surface.bannerHover} flex min-h-8 w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-none px-3 py-1.5 text-xs text-foreground transition-colors pointer-coarse:min-h-11`}
        >
          <ListTodoIcon className="rpiv-todo-icon" />
          <span className="flex min-w-0 flex-1 items-center gap-1.5 text-left">
            <span className="shrink-0 font-medium text-foreground">{counts}</span>
            {currentLabel ? (
              <span className="min-w-0 truncate font-normal text-muted-foreground">
                · {currentLabel}
              </span>
            ) : null}
          </span>
          <ChevronDownIcon
            className={`rpiv-todo-icon rpiv-todo-chevron${expanded ? " rpiv-todo-chevron-open" : ""}`}
          />
        </button>
      </div>
      {connection === "connected" ? (
        <TodoNotice error={error} truncated={snapshot?.truncated === true} onRetry={refresh} />
      ) : null}
      <section
        id={bodyId}
        aria-labelledby={toggleId}
        aria-hidden={!expanded}
        inert={!expanded}
        className={`rpiv-todo-body pointer-coarse:relative ${expanded ? `rpiv-todo-body-open ${surface.divider}` : "rpiv-todo-body-closed"}`}
      >
        <TodoList items={sorted} expanded={expanded} />
      </section>
    </div>
  );
});
