// Environments: the reply's thread's project's environments (the project
// checkout, worktrees, other workspaces) as a dashboard of parallel work. The
// list and the threads on each environment come first (project_environments);
// each row's git status and pull request are read when the row is on screen,
// a few at a time (project_environment). A row opens its newest thread in BB,
// each thread line its own thread. Read-only: nothing here changes a checkout.
// It polls, with backoff, only while visible and while a thread runs.
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  experimental_PluginRpcCallError as PluginRpcCallError,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
  UrlLink,
  useBbNavigate,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { Icon } from "@bb-plugins/ui/icon";
import { cn } from "@bb-plugins/ui/utils";
import { useMergedRefs } from "../kit/refs";
import {
  aheadBehindLabel,
  environmentTitle,
  kindLabel,
  LIFE_LABEL,
  liveThreads,
  openingThread,
  threadSummary,
  type CheckoutStatus,
  type EnvironmentDetailResult,
  type EnvironmentInfo,
  type EnvironmentKind,
  type EnvironmentLife,
  type EnvironmentPull,
  type EnvironmentThread,
  type EnvironmentsView,
} from "../../../core/components/manage/environments";
import {
  PR_STATE_LABEL,
  relativeTime,
  RUNNING,
  threadStatusLabel,
  type EnvironmentsResult,
  type PullRequestState,
} from "../../../core/components/project/project";
import {
  environmentPull,
  forgeReadAt,
  noPullLabel,
  parseThreadStatuses,
  SOURCE_CONTROL_PLUGIN_ID,
  statusPending,
  type StatusTone,
} from "../../../core/components/project/sourceControl";
import { sourceControlContract } from "../../../contract/source-control";
import type { rpcContract } from "../../../contract/rpc";
import { useUiRuntime } from "../../block/runtime";
import { propsKey, usePersistedState } from "../../block/usePersistedState";
import {
  formatNumber,
  TONE_BADGE,
  TONE_DOT,
  TONE_TEXT,
  type Props,
  type Tone,
} from "../../block/values";
import {
  DETAIL_CONCURRENCY,
  detailFailed,
  detailMessage,
  detailsDue,
  ENVIRONMENT_PAGE,
  pullToShow,
  shownEnvironments,
} from "./environments-logic";
import { FOCUS_RING } from "../inputs/inputs";
import { RISE, SMOOTH_HEIGHT_CLASS, useEntrance, useSmoothHeight } from "../kit/motion";
import {
  EXACT_TIME,
  FailureLine,
  Freshness,
  FreshnessPlaceholder,
  NeedsThread,
  Panel,
  QuietLine,
  ShowAll,
  useNow,
  useProjectQuery,
  useVisible,
} from "../kit/kit";
import { LiveDot, statusTone } from "../project/threads";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Badge } from "@bb-plugins/ui/badge";
import { Skeleton } from "@bb-plugins/ui/skeleton";

/** Thread lines a row lists; the rest are counted. */
const THREAD_LINES = 3;

// A pull request's state wears Source Control's colours (its PR_LOOK and state icons), so a
// pull request looks the same in both plugins. Merged is the theme's --pr-merged purple.
// Class strings stay literal so Tailwind finds them.
export const STATE_TEXT: Record<PullRequestState, string> = {
  open: "text-success",
  draft: "text-[var(--tertiary-foreground)]",
  merged: "text-[var(--pr-merged,var(--color-timeline-accent,var(--primary)))]",
  closed: "text-destructive",
};
export const STATE_ICON: Record<PullRequestState, string> = {
  open: "GitPullRequest",
  draft: "GitPullRequestDraft",
  merged: "GitMerge",
  closed: "GitPullRequestClosed",
};

const KIND_ICON: Record<EnvironmentKind, string> = {
  checkout: "FolderGit",
  worktree: "GitBranch",
  "managed-worktree": "GitBranch",
  personal: "UserRound",
  folder: "Folder",
  other: "ComputerCloud",
};

const LIFE_TONE: Record<EnvironmentLife, Tone> = {
  ready: "neutral",
  creating: "info",
  error: "bad",
  retiring: "warn",
  destroyed: "neutral",
  "host-gone": "warn",
};

interface ReadDetail {
  /** When it was last read; 0 to have it read again. */
  readonly at: number;
  readonly result: EnvironmentDetailResult;
  /** Why the last read failed, when `result` is from an earlier one. */
  readonly problem: string | null;
}

/** The details read so far per thread and environment, kept across remounts so a row reopens with what it showed. */
const detailCache = new Map<string, ReadDetail>();

export function Environments({ props }: { props: Props }) {
  const { threadId } = useUiRuntime();
  if (threadId === null) {
    return (
      <NeedsThread icon="FolderGit">
        <span className="font-medium text-foreground">Environments</span> needs a thread: in a reply
        it shows that thread's project's checkout and worktrees, the threads on each, their
        uncommitted changes and pull requests.
      </NeedsThread>
    );
  }
  return <EnvironmentsPanel threadId={threadId} stateId={`${propsKey(props)}:environments`} />;
}

interface ViewState {
  readonly all: boolean;
  readonly pages: number;
}

function acceptView(stored: unknown): ViewState | null {
  if (typeof stored !== "object" || stored === null) return null;
  const { all, pages } = stored as Record<string, unknown>;
  return typeof all === "boolean" &&
    typeof pages === "number" &&
    Number.isInteger(pages) &&
    pages >= 1
    ? { all, pages }
    : null;
}

function EnvironmentsPanel({ threadId, stateId }: { threadId: string; stateId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [ref, visible] = useVisible<HTMLDivElement>();
  const { query, refresh, retry } = useProjectQuery<EnvironmentsResult>(
    `environments\0${threadId}`,
    () => rpc.call("project_environments", { threadId }),
    {
      visible,
      live: (answer) =>
        answer.ok &&
        answer.environments.some(
          (environment) => environment.life === "creating" || environment.threadCounts.running > 0,
        ),
    },
  );
  const answer = query.status === "ready" ? query.answer : null;
  const view = answer?.ok ? answer : null;
  const now = useNow(visible && view !== null, 15_000);
  const readDetail = useCallback(
    (environmentId: string) => rpc.call("project_environment", { threadId, environmentId }),
    [rpc, threadId],
  );
  const details = useDetails(threadId, view, readDetail);
  const running =
    view === null
      ? 0
      : view.environments.reduce((sum, environment) => sum + environment.threadCounts.running, 0);
  const waiting =
    view === null
      ? 0
      : view.environments.reduce(
          (sum, environment) => sum + environment.threadCounts.needsInput,
          0,
        );
  const onRefresh = useCallback(() => {
    details.reread();
    void refresh();
  }, [details, refresh]);
  return (
    <div ref={ref} className="min-w-0">
      <Panel
        label="Environments"
        header={
          <>
            <span className="flex min-w-0 items-center gap-1">
              <Icon name="FolderGit" aria-hidden className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate font-medium text-foreground" title="Environments">
                Environments
              </span>
              {view === null ? null : (
                <span className="tabular-nums">{formatNumber(view.environments.length)}</span>
              )}
            </span>
            {running > 0 ? (
              <span className="flex items-center gap-1 tabular-nums">
                <LiveDot tone="info" live />
                {running} running
              </span>
            ) : null}
            {waiting > 0 ? (
              <span className={cn("tabular-nums", TONE_TEXT.warn)}>{waiting} need input</span>
            ) : null}
            {query.status === "loading" ? (
              <FreshnessPlaceholder settingUp={query.settingUp} />
            ) : view === null ? null : (
              <Freshness
                at={view.fetchedAt}
                stored={false}
                refreshing={query.refreshing}
                onRefresh={onRefresh}
                now={now}
              />
            )}
          </>
        }
      >
        {answer === null ? (
          <LoadingEnvironment />
        ) : !answer.ok ? (
          <FailureLine failure={answer} onRetry={retry} />
        ) : (
          <EnvironmentList view={answer} details={details} now={now} stateId={stateId} />
        )}
      </Panel>
    </div>
  );
}

/** Reserve one checkout, its Git summary and the first thread rows. */
function LoadingEnvironment() {
  return (
    <output
      aria-label="Loading environments"
      className="@container flex min-w-0 flex-col gap-1 py-2 pl-9 pr-3"
    >
      <div className="flex h-10 flex-col justify-center gap-2 @max-lg:h-16">
        <Skeleton className="h-3 w-3/4 rounded-sm" />
        <Skeleton className="h-2 w-1/2 rounded-sm" />
      </div>
      <div className="flex h-5 items-center gap-2 @max-lg:h-11 max-md:h-11 pointer-coarse:h-11">
        <Skeleton className="h-2 w-24 rounded-sm" />
        <Skeleton className="h-2 w-16 rounded-sm" />
      </div>
      <div>
        <div className="flex h-5 items-center max-md:h-11 pointer-coarse:h-11">
          <Skeleton className="h-3 w-2/3 rounded-sm" />
        </div>
        <div className="flex h-5 items-center max-md:h-11 pointer-coarse:h-11">
          <Skeleton className="h-3 w-4/5 rounded-sm" />
        </div>
      </div>
    </output>
  );
}

interface Details {
  get(environmentId: string): EnvironmentDetailResult | null;
  /** Watches a row: its detail is read while it is on screen. Returns the unwatch. */
  watch(element: Element, environmentId: string): () => void;
  /** Why the last read of what `get` gives failed, when it is from an earlier one. */
  problem(environmentId: string): string | null;
  /** Reads a row again, or (Refresh) every row on screen, showing meanwhile what it had. */
  reread(environmentId?: string): void;
}

/**
 * Each environment's git status and pull request, read for the rows on
 * screen, DETAIL_CONCURRENCY at a time; rows with a running thread are read
 * again once their detail is LIVE_DETAIL_MS old (on the list's next poll).
 * A read that failed before its row came on screen is made again; one that
 * fails later keeps what the row shows.
 */
function useDetails(
  threadId: string,
  view: EnvironmentsView | null,
  read: (environmentId: string) => Promise<EnvironmentDetailResult>,
): Details {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  /** The rows on screen, with when each came on. */
  const onScreen = useRef(new Map<string, number>());
  const reading = useRef(new Set<string>());
  const environments = useMemo(
    () => new Map((view?.environments ?? []).map((environment) => [environment.id, environment])),
    [view],
  );
  const order = useMemo(
    () => (view?.environments ?? []).map((environment) => environment.id),
    [view],
  );

  /** What was read of a row; `due` when it is to be read again whatever its age. */
  const known = useCallback(
    (environmentId: string): (ReadDetail & { readonly due: boolean }) | null => {
      const cached = detailCache.get(`${threadId}\0${environmentId}`);
      if (cached === undefined) return null;
      const failed = cached.problem !== null || detailFailed(cached.result);
      return {
        ...cached,
        due:
          cached.at === 0 ||
          (failed && cached.at < (onScreen.current.get(environmentId) ?? Number.POSITIVE_INFINITY)),
      };
    },
    [threadId],
  );

  const pump = useRef(() => {});
  const readDue = useCallback(() => {
    const free = DETAIL_CONCURRENCY - reading.current.size;
    if (free <= 0) return;
    const key = (environmentId: string) => `${threadId}\0${environmentId}`;
    const readAt = new Map<string, number>();
    for (const id of order) {
      const cached = known(id);
      if (cached !== null && !cached.due) readAt.set(id, cached.at);
    }
    const due = detailsDue(
      order.filter((id) => onScreen.current.has(id)),
      environments,
      readAt,
      reading.current,
      Date.now(),
    ).slice(0, free);
    for (const id of due) {
      reading.current.add(id);
      void read(id)
        .catch((cause: unknown): EnvironmentDetailResult => ({
          ok: false,
          reason: "unavailable",
          message: cause instanceof Error ? cause.message : String(cause),
        }))
        .then((result) => {
          const shown = detailCache.get(key(id))?.result;
          const keep = shown !== undefined && !detailFailed(shown) && detailFailed(result);
          detailCache.set(key(id), {
            at: Date.now(),
            result: keep ? shown : result,
            problem: keep ? detailMessage(result) : null,
          });
          reading.current.delete(id);
          rerender();
          pump.current();
        });
    }
  }, [threadId, order, environments, read, known]);

  // Observers and completed requests should only schedule work for a committed list.
  useEffect(() => {
    pump.current = readDue;
    readDue();
    return () => {
      pump.current = () => {};
    };
  }, [readDue]);

  const observer = useRef<IntersectionObserver | null>(null);
  const ids = useRef(new WeakMap<Element, string>());
  // Rows' effects run before this component's, so the observer is made by the first row that asks for it.
  const observing = useRef(() => {
    observer.current ??= new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = ids.current.get(entry.target);
          if (id === undefined) continue;
          if (entry.isIntersecting) {
            if (!onScreen.current.has(id)) onScreen.current.set(id, Date.now());
          } else onScreen.current.delete(id);
        }
        pump.current();
      },
      { rootMargin: "200px 0px" },
    );
    return observer.current;
  });
  useEffect(
    () => () => {
      observer.current?.disconnect();
      observer.current = null;
    },
    [],
  );

  return useMemo<Details>(
    () => ({
      get(environmentId) {
        const read = known(environmentId);
        return read === null || (read.due && detailFailed(read.result)) ? null : read.result;
      },
      problem: (environmentId) => known(environmentId)?.problem ?? null,
      watch(element, environmentId) {
        ids.current.set(element, environmentId);
        observing.current().observe(element);
        return () => {
          observer.current?.unobserve(element);
          ids.current.delete(element);
          onScreen.current.delete(environmentId);
        };
      },
      reread(environmentId) {
        for (const id of environmentId === undefined ? onScreen.current.keys() : [environmentId]) {
          const cached = detailCache.get(`${threadId}\0${id}`);
          if (cached !== undefined) detailCache.set(`${threadId}\0${id}`, { ...cached, at: 0 });
        }
        pump.current();
        rerender();
      },
    }),
    [threadId, known],
  );
}

function EnvironmentList({
  view,
  details,
  now,
  stateId,
}: {
  view: EnvironmentsView;
  details: Details;
  now: number;
  stateId: string;
}) {
  const [state, setState] = usePersistedState<ViewState>(
    stateId,
    { all: false, pages: 1 },
    acceptView,
  );
  const { outer, inner } = useSmoothHeight<HTMLDivElement, HTMLDivElement>();
  if (view.environments.length === 0) {
    return (
      <QuietLine className="px-3 min-h-10 items-center py-2">
        This project has no environments.
      </QuietLine>
    );
  }
  const shown = shownEnvironments(view.environments, state.all, state.pages);
  return (
    <div ref={outer} className={cn("min-w-0", SMOOTH_HEIGHT_CLASS)}>
      <div ref={inner} className="min-w-0">
        <ul className="m-0 flex min-w-0 list-none flex-col p-0">
          {shown.rows.map((environment) => (
            <EnvironmentRow
              key={environment.id}
              environment={environment}
              detail={environment.detail ?? details.get(environment.id)}
              details={details}
              now={now}
            />
          ))}
        </ul>
        {shown.hidden > 0 ? (
          <ShowAll
            count={view.environments.length}
            noun="environments"
            onClick={() => setState({ all: true, pages: 1 })}
          />
        ) : shown.more > 0 ? (
          <MoreButton
            count={Math.min(ENVIRONMENT_PAGE, shown.more)}
            onClick={() => setState((previous) => ({ ...previous, pages: previous.pages + 1 }))}
          />
        ) : null}
        {view.threadsTruncated ? (
          <QuietLine icon="Info" className="border-t border-border/60 px-3 py-2">
            This project has more threads than were read: thread counts may be short.
          </QuietLine>
        ) : null}
      </div>
    </div>
  );
}

function MoreButton({ count, onClick }: { count: number; onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      onClick={onClick}
      className="h-auto w-full gap-1 rounded-none border-t border-border py-2 font-normal text-muted-foreground max-md:min-h-11 pointer-coarse:min-h-11"
    >
      Show {count} more
      <Icon name="ChevronDown" aria-hidden />
    </Button>
  );
}

function EnvironmentRow({
  environment,
  detail,
  details,
  now,
}: {
  environment: EnvironmentInfo;
  detail: EnvironmentDetailResult | null;
  details: Details;
  now: number;
}) {
  const rise = useEntrance<HTMLLIElement>(RISE);
  const element = useRef<HTMLLIElement | null>(null);
  const setRef = useMergedRefs(element, rise);
  useEffect(() => {
    const node = element.current;
    if (node === null) return;
    const unwatch = details.watch(node, environment.id);
    return () => unwatch();
  }, [details, environment.id]);
  const navigate = useBbNavigate();
  const opening = openingThread(environment);
  const title = environmentTitle(environment);
  const life = LIFE_LABEL[environment.life];
  const live = liveThreads(environment);
  const lines = (live.length > 0 ? live : environment.threads).slice(
    0,
    live.length > 0 ? THREAD_LINES : 1,
  );
  const unlisted = environment.threadCounts.total - lines.length;
  const heading = (
    <>
      <Icon
        name={KIND_ICON[environment.kind]}
        aria-hidden
        className="size-4 shrink-0 text-muted-foreground"
      />
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-1">
        <span
          className={cn(
            "min-w-0 max-w-full truncate text-[13px] font-medium leading-5 text-foreground",
            environment.branch !== null && "font-mono text-[12.5px]",
          )}
        >
          {title}
        </span>
        <span
          className="min-w-0 truncate text-[11px] leading-4 text-muted-foreground"
          title={kindLabel(environment)}
        >
          {kindLabel(environment)}
        </span>
        {environment.current ? (
          <Badge variant="info" className="h-5 px-1 py-0 font-medium">
            this thread
          </Badge>
        ) : null}
        {life === null ? null : (
          <Badge
            variant={TONE_BADGE[LIFE_TONE[environment.life]]}
            className="h-5 px-1 py-0 font-medium"
          >
            {life}
          </Badge>
        )}
      </span>
      {environment.activeAt === null ? null : (
        <time
          dateTime={new Date(environment.activeAt).toISOString()}
          title={`Last thread activity ${EXACT_TIME.format(environment.activeAt)}`}
          className="shrink-0 text-[11px] leading-5 tabular-nums text-muted-foreground"
        >
          {relativeTime(environment.activeAt, now)}
        </time>
      )}
    </>
  );
  return (
    <li ref={setRef} className="min-w-0 border-b border-border/60 last:border-b-0">
      {opening === null ? (
        <div
          className="flex min-w-0 items-center gap-2 px-3 pt-2"
          title={environment.path ?? undefined}
        >
          {heading}
          <span aria-hidden className="size-3.5 shrink-0" />
        </div>
      ) : (
        <button
          type="button"
          onClick={() => navigate.toThread(opening.id)}
          title={`Open “${opening.title}”${environment.path === null ? "" : `\n${environment.path}`}`}
          aria-label={`${title}, ${kindLabel(environment)}: open its newest thread, ${opening.title}`}
          className={cn(
            "group/row flex w-full min-w-0 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-2 px-3 pt-2 text-left transition-colors duration-150 hover:bg-state-hover",
            FOCUS_RING,
          )}
        >
          {heading}
          <Icon
            name="ChevronRight"
            aria-hidden
            className="size-3.5 shrink-0 text-muted-foreground transition-colors duration-150 group-hover/row:text-foreground"
          />
        </button>
      )}
      <div className="@container flex min-w-0 flex-col gap-1 pb-2 pl-9 pr-3 pt-1">
        {/* Two 20px lines and their gap occupy the same space as the PR action. */}
        <div
          className={cn(
            "flex min-w-0 items-center",
            (environment.git || environment.life === "creating") &&
              "@max-lg:min-h-11 max-md:min-h-11 pointer-coarse:min-h-11",
          )}
        >
          <Facts
            environment={environment}
            now={now}
            detail={detail}
            problem={details.problem(environment.id)}
            onRetry={() => details.reread(environment.id)}
          />
        </div>
        {lines.length === 0 ? (
          <span className="text-[11.5px] leading-5 text-muted-foreground">No threads</span>
        ) : (
          <ul
            className="-ml-1 mb-0 mr-0 mt-0 flex min-w-0 list-none flex-col p-0"
            aria-label={`Threads on ${title}: ${threadSummary(environment)}`}
          >
            {lines.map((thread) => (
              <ThreadLine key={thread.id} thread={thread} />
            ))}
            {unlisted > 0 ? (
              <li className="pl-1 text-[11px] leading-5 text-muted-foreground">
                +{formatNumber(unlisted)} more ({threadSummary(environment)})
              </li>
            ) : null}
          </ul>
        )}
      </div>
    </li>
  );
}

function ThreadLine({ thread }: { thread: EnvironmentThread }) {
  const navigate = useBbNavigate();
  const tone = statusTone(thread);
  return (
    <li className="min-w-0">
      <button
        type="button"
        onClick={() => navigate.toThread(thread.id)}
        title={`Open “${thread.title}”`}
        className={cn(
          "group/thread flex w-full min-w-0 max-md:min-h-11 pointer-coarse:min-h-11 cursor-pointer items-center gap-2 rounded-sm px-1 text-left text-[12px] leading-5 transition-colors duration-150 hover:bg-state-hover",
          FOCUS_RING,
        )}
      >
        <LiveDot tone={tone} live={RUNNING[thread.status] && !thread.archived} />
        <span
          className={cn(
            "min-w-0 flex-1 truncate",
            thread.archived ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {thread.subthread ? <span className="text-muted-foreground">↳ </span> : null}
          {thread.title}
        </span>
        <span
          className={cn(
            "shrink-0 text-[11px] font-medium",
            tone === "neutral" ? "text-muted-foreground" : TONE_TEXT[tone],
          )}
        >
          {threadStatusLabel(thread)}
        </span>
      </button>
    </li>
  );
}

/** Stack the two Git counts beside the pull request when the row is narrow. */
function Facts({
  environment,
  now,
  detail,
  problem,
  onRetry,
}: {
  environment: EnvironmentInfo;
  now: number;
  detail: EnvironmentDetailResult | null;
  problem: string | null;
  onRetry: () => void;
}) {
  if (detail === null || environment.life === "creating") {
    return (
      <output aria-label="Reading git status" className="flex h-5 items-center gap-2">
        <Skeleton className="h-2 w-24 rounded-sm" />
        <Skeleton className="h-2 w-16 rounded-sm" />
      </output>
    );
  }
  if (!detail.ok)
    return (
      <FactLine icon="AlertCircle" onRetry={onRetry}>
        {detail.message}
      </FactLine>
    );
  const checkout = detail.checkout;
  if (!checkout.ok) {
    const icon =
      checkout.reason === "not-git"
        ? "Folder"
        : checkout.reason === "gone"
          ? "Unavailable"
          : "FolderUnknown";
    return (
      <FactLine
        icon={icon}
        tone={checkout.reason === "missing" ? "warn" : "neutral"}
        title={checkout.path ?? undefined}
        onRetry={detailFailed(detail) ? onRetry : undefined}
      >
        {checkout.message}
        {checkout.path === null ? null : <span className="sr-only">: {checkout.path}</span>}
      </FactLine>
    );
  }
  return (
    <span className="flex w-full min-w-0 items-center gap-3 text-[11.5px] leading-5 text-muted-foreground">
      <span className="flex min-w-0 items-center gap-x-3 gap-y-1 @max-lg:flex-1 @max-lg:flex-col @max-lg:items-stretch">
        <Uncommitted status={checkout} />
        <Position status={checkout} environment={environment} />
      </span>
      {/* Its wait and its Retry are about these threads on this branch, so others start anew. */}
      {detail.pull === null ? null : (
        <PullFact
          key={[checkout.branch, ...[...detail.threadIds].sort()].join()}
          now={now}
          pull={detail.pull}
          threadIds={detail.threadIds}
          branch={checkout.branch}
        />
      )}
      {problem === null ? null : (
        <span title={`Last read failed: ${problem}`} className="flex shrink-0">
          <Icon
            name="AlertCircle"
            aria-label={`Last read failed: ${problem}`}
            className={cn("size-3", TONE_TEXT.warn)}
          />
        </span>
      )}
    </span>
  );
}

function FactLine({
  icon,
  tone = "neutral",
  title,
  onRetry,
  children,
}: {
  icon: string;
  tone?: Tone;
  title?: string;
  onRetry?: () => void;
  children: ReactNode;
}) {
  return (
    <span
      title={title}
      className={cn(
        "flex min-h-5 min-w-0 gap-1 text-[11.5px] leading-5",
        onRetry === undefined ? "items-start" : "items-center",
        tone === "neutral" ? "text-muted-foreground" : TONE_TEXT[tone],
      )}
    >
      <Icon
        name={icon}
        aria-hidden
        className={cn("size-3.5 shrink-0", onRetry === undefined && "mt-[3px]")}
      />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
      {onRetry === undefined ? null : (
        <CompactButton
          variant="ghost"
          size="sm"
          onClick={onRetry}
          className="shrink-0 max-md:min-h-11 pointer-coarse:min-h-11"
        >
          Retry
        </CompactButton>
      )}
    </span>
  );
}

function Uncommitted({ status }: { status: CheckoutStatus }) {
  const { files, additions, deletions, complete } = status.uncommitted;
  if (files === 0) return <span title="No uncommitted changes">clean</span>;
  return (
    <span
      className="flex min-w-0 items-center gap-1 tabular-nums"
      title={`${files} file${files === 1 ? "" : "s"} with uncommitted changes${complete ? "" : " (some without line counts)"}`}
    >
      <span className="text-success">+{formatNumber(additions)}</span>
      <span className="text-destructive">−{formatNumber(deletions)}</span>
      <span className="min-w-0 truncate">
        · {formatNumber(files)} uncommitted {files === 1 ? "file" : "files"}
      </span>
    </span>
  );
}

function Position({
  status,
  environment,
}: {
  status: CheckoutStatus;
  environment: EnvironmentInfo;
}) {
  if (status.checkout === "detached")
    return (
      <span className="truncate font-mono" title={status.head ?? undefined}>
        detached {status.head ?? ""}
      </span>
    );
  if (status.checkout === "unborn")
    return (
      <span className="truncate" title="No commits yet">
        no commits yet
      </span>
    );
  if (status.onBase)
    return (
      <span className="truncate" title={status.base}>
        {status.base === status.defaultBranch ? "default branch" : `on base ${status.base}`}
      </span>
    );
  if (status.ahead === null || status.behind === null)
    return (
      <span className="truncate" title={`No merge base with ${status.base}`}>
        no merge base with {status.base}
      </span>
    );
  // The branch BB recorded may lag the checkout: say what is checked out when it differs.
  const moved = status.branch !== null && status.branch !== environment.branch;
  return (
    <span className="flex min-w-0 items-center gap-1 tabular-nums" title={aheadBehindLabel(status)}>
      <span className={cn("flex items-center", status.ahead > 0 && "text-foreground")}>
        <Icon name="ArrowUp" aria-hidden className="size-3" />
        {formatNumber(status.ahead)}
      </span>
      <span className={cn("flex items-center", status.behind > 0 && TONE_TEXT.warn)}>
        <Icon name="ArrowDown" aria-hidden className="size-3" />
        {formatNumber(status.behind)}
      </span>
      <span className="min-w-0 truncate font-mono">{status.base}</span>
      <span className="sr-only">{aheadBehindLabel(status)}</span>
      {moved ? <span className="min-w-0 truncate">· on {status.branch}</span> : null}
    </span>
  );
}

const STATUS_TONE: Record<StatusTone, Tone> = {
  neutral: "neutral",
  warning: "warn",
  error: "bad",
  success: "good",
  merged: "neutral",
};

/** How long a fact waits for Source Control's rows without hearing anything new. */
const GIVE_UP_MS = 15_000;

/** What bb answers when Source Control is missing, or too old to know a call or its input. */
const NO_SUCH_CALL = new Set([
  "unknown_method",
  "invalid_input",
  "plugin_not_found",
  "plugin_not_running",
]);
const noSuchCall = (error: unknown) =>
  error instanceof PluginRpcCallError && NO_SUCH_CALL.has(error.code);

/**
 * Source Control's rows for threads, whose checkout is on `branch` when that
 * is known. What it keeps is about the threads and branch it began with, so a
 * component whose threads or branch change needs a `key` made of them.
 *
 * Only these threads' rows that aren't answers yet count, missing or still
 * being read: `waiting` while they are on their way (bb asks once the component
 * is on the page, so its first frame waits too), then `failure` when a read
 * failed or nothing changed for GIVE_UP_MS. `retry` has Source Control read
 * those threads now. A row that is no answer even then won't become one by
 * waiting, so it is a failure at once.
 */
export function useThreadStatuses(threadIds: readonly string[], branch: string | null = null) {
  const rows = useRpcKeyedQuery({
    pluginId: SOURCE_CONTROL_PLUGIN_ID,
    contract: sourceControlContract,
    method: "statusForThread",
    keys: threadIds,
    enabled: threadIds.length > 0,
  });
  const refresh = useRpcMutation({
    pluginId: SOURCE_CONTROL_PLUGIN_ID,
    contract: sourceControlContract,
    method: "refreshThread",
  });
  const [asked, setAsked] = useState(false);
  // oxlint-disable-next-line react/set-state-in-effect -- the read starts with the mount, so the first render has not asked
  useEffect(() => setAsked(true), []);
  const [gaveUpOn, setGaveUpOn] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  /** Set once a Retry has run its course, until every row is an answer. */
  const [retried, setRetried] = useState<{ readonly error: string | null } | null>(null);
  const statuses = parseThreadStatuses(rows.data);
  const pending = threadIds.filter((id) => statusPending(statuses[id], branch));
  const unanswered = threadIds.filter(
    (id) => !Object.hasOwn(rows.data ?? {}, id) || pending.includes(id),
  );
  const heard =
    unanswered.length > 0 ? JSON.stringify(threadIds.map((id) => statuses[id] ?? null)) : "";
  const asking = rows.isFetching || !asked;
  // Source Control announces a pending row once it has read it; a missing one comes only with a read.
  const coming = asking || (pending.length > 0 && rows.error === null);
  const listening = heard !== "" && !retrying && retried === null && coming && gaveUpOn !== heard;
  const waiting = listening || (heard !== "" && retrying);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- every row answered, which only the rows can say
    if (heard === "") setRetried(null);
    if (!listening) return;
    const timer = setTimeout(() => setGaveUpOn(heard), GIVE_UP_MS);
    return () => clearTimeout(timer);
  }, [listening, heard, retried]);
  const retry = async () => {
    setGaveUpOn(null);
    setRetried(null);
    setRetrying(true);
    const calls = await Promise.allSettled(
      unanswered.map((threadId) => refresh.mutate({ threadId, reprobe: true })),
    );
    await rows.refetch();
    const errors = calls.flatMap((call) =>
      call.status === "rejected" ? [call.reason as Error] : [],
    );
    // Without the call, all there is to do is wait for the rows again.
    if (!errors.some(noSuchCall)) setRetried({ error: errors[0]?.message ?? null });
    setRetrying(false);
  };
  return {
    statuses,
    waiting,
    failure:
      heard === "" || waiting
        ? null
        : (retried?.error ?? rows.error?.message ?? "it hasn't read this yet"),
    retry: () => void retry(),
  };
}

/**
 * Local (bb-plugins): the branch's pull request as Source Control's rows for
 * the environment's threads say. The rows are watched while the fact shows,
 * so Source Control reads a thread it hasn't read lately, and a newer row
 * replaces the one the detail carried. Says when the pull request was read,
 * when the row tells.
 */
function PullFact({
  pull,
  threadIds,
  branch,
  now,
}: {
  pull: EnvironmentPull;
  threadIds: readonly string[];
  branch: string | null;
  now: number;
}) {
  const rows = useThreadStatuses(branch === null ? [] : threadIds, branch);
  const live = branch === null ? null : environmentPull(threadIds, rows.statuses, branch);
  const shown = pullToShow(pull, live, rows);
  if (shown === null) {
    return (
      <output aria-label="Reading the pull request" className="flex h-5 items-center">
        <Skeleton className="h-2 w-20 rounded-sm" />
      </output>
    );
  }
  if (!shown.ok) {
    const content = (
      <>
        <Icon name="GitPullRequest" aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">PR unknown</span>
      </>
    );
    const shape = "flex min-w-0 max-w-[45%] items-center gap-1";
    if (rows.failure === null) {
      return (
        <span className={shape} title={shown.message}>
          {content}
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={rows.retry}
        title={`Source Control couldn't say: ${rows.failure}\nPress to retry`}
        aria-label="PR unknown: retry"
        className={cn(
          shape,
          "cursor-pointer rounded-sm hover:text-foreground max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11",
          FOCUS_RING,
        )}
      >
        {content}
      </button>
    );
  }
  const read = forgeReadAt(shown.forge);
  const readText =
    read === null ? "" : read.at === null ? "never read" : `read ${relativeTime(read.at, now)}`;
  const failed = read?.failed ?? null;
  const pr = shown.pullRequest;
  if (pr === null) {
    return (
      <span
        className="flex min-w-0 max-w-[45%] items-center gap-1"
        title={[
          noPullLabel(shown.forge),
          failed === null ? "" : `Last read failed: ${failed}`,
          readText,
        ]
          .filter((part) => part !== "")
          .join("\n")}
      >
        <Icon name="GitPullRequest" aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">{noPullLabel(shown.forge)}</span>
      </span>
    );
  }
  const tone = STATUS_TONE[shown.tone];
  return (
    <UrlLink
      href={pr.url}
      title={[
        `#${pr.number} ${pr.title}`,
        `${PR_STATE_LABEL[pr.state]} · ${shown.line}`,
        readText,
        failed === null ? "" : `Last read failed: ${failed}`,
      ]
        .filter((part) => part !== "")
        .join("\n")}
      className={cn(
        "flex min-w-0 max-w-[45%] items-center gap-1 rounded-sm text-muted-foreground no-underline hover:text-foreground hover:underline max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11",
        FOCUS_RING,
      )}
    >
      <Icon
        name={STATE_ICON[pr.state]}
        aria-hidden
        className={cn("size-3.5 shrink-0", STATE_TEXT[pr.state])}
      />
      <span className="truncate tabular-nums text-foreground">#{pr.number}</span>
      <span className="truncate">{PR_STATE_LABEL[pr.state]}</span>
      <span className="flex min-w-0 items-center gap-1">
        {tone === "neutral" ? null : (
          <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[tone])} />
        )}
        <span className="min-w-0 truncate">{shown.line}</span>
      </span>
      {failed === null ? null : (
        <Icon
          name="AlertCircle"
          aria-label="Last read failed"
          className={cn("size-3 shrink-0", TONE_TEXT.warn)}
        />
      )}
    </UrlLink>
  );
}
