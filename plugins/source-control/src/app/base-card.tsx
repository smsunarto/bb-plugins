/**
 * The target branch under the workspace: the common base the applied branches
 * meet the target at, and the target's history below it. Ported from
 * gitbutler (`src/app/workspace-lane.tsx` `BaseCard`). The base comes from the
 * workspace read the tab already has; the history below it is read from the
 * checkout's host only once the reader opens the card, and once per base,
 * since history under a commit never changes.
 */
import { experimental_useRpcQuery as useRpcQuery } from "@get-bb/plugin-sdk/app";
import { memo, useState } from "react";
import { describeProblem, type Target } from "../core/change.ts";
import { BASE_HISTORY_MAX, BASE_HISTORY_PAGE, type BaseCommit } from "../core/history.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { absoluteTime, cx, shortAge, shortId } from "./format.ts";
import { CompactButton } from "@bb-plugins/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@bb-plugins/ui/collapsible";
import {
  COARSE_ROW_CLASS,
  COARSE_TARGET_CLASS,
  DISCLOSURE,
  DisclosureChevron,
  RelativeAge,
} from "./ui.tsx";
import { useActive } from "./surface-active.ts";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Item } from "@bb-plugins/ui/item";

/**
 * How many commits to list. The window belongs to the base it was opened on:
 * a new base is a different history, so it starts over at one page.
 */
function useHistoryWindow(from: string) {
  const [page, setPage] = useState({ from, limit: BASE_HISTORY_PAGE });
  const limit = page.from === from ? page.limit : BASE_HISTORY_PAGE;
  const grow = () =>
    setPage({ from, limit: Math.min(BASE_HISTORY_MAX, limit + BASE_HISTORY_PAGE) });
  return { limit, grow };
}

function CommitRow({ commit }: { commit: BaseCommit }) {
  return (
    <li
      className="min-w-0 border-t border-border-hairline px-1 first:border-t-0"
      data-testid="sc-base-commit"
    >
      <Item size="row" className="min-w-0">
        <span
          className="min-w-0 flex-1 truncate text-xs leading-4 text-foreground"
          title={commit.subject}
        >
          {commit.subject || "(no message)"}
        </span>
        <code
          className="shrink-0 font-mono text-[11px] leading-4 text-muted-foreground"
          translate="no"
        >
          {shortId(commit.id)}
        </code>
        <time
          className="shrink-0 text-[11px] leading-4 text-muted-foreground tabular-nums"
          dateTime={commit.createdAt}
          title={absoluteTime(commit.createdAt)}
        >
          <RelativeAge every={30_000} render={(now) => shortAge(commit.createdAt, now)} />
        </time>
      </Item>
    </li>
  );
}

function HistoryProblem({
  message,
  fetching = false,
  onRetry,
  bordered = false,
}: {
  message: string;
  fetching?: boolean;
  onRetry: () => void;
  bordered?: boolean;
}) {
  return (
    <div
      className={cx(
        "flex min-w-0 flex-wrap items-center gap-2 px-3 py-2",
        bordered && "border-t border-border-hairline",
      )}
    >
      <p className="m-0 min-w-0 flex-1 text-xs leading-4 text-muted-foreground">{message}</p>
      <CompactButton
        size="sm"
        variant="outline"
        className={COARSE_TARGET_CLASS}
        disabled={fetching}
        onClick={onRetry}
      >
        {fetching ? "Trying…" : "Try again"}
      </CompactButton>
    </div>
  );
}

function HistoryFooter({
  pageError,
  more,
  loadingMore,
  fetching,
  onRetry,
  onGrow,
}: {
  pageError: string | null;
  more: boolean;
  loadingMore: boolean;
  fetching: boolean;
  onRetry: () => void;
  onGrow: () => void;
}) {
  if (pageError) {
    return (
      <HistoryProblem
        message={`Couldn't load earlier commits. ${pageError}`}
        fetching={fetching}
        onRetry={onRetry}
        bordered
      />
    );
  }
  if (!more && !loadingMore) return null;
  return (
    <div className="border-t border-border-hairline px-3 py-2">
      <CompactButton
        size="sm"
        variant="outline"
        className={COARSE_TARGET_CLASS}
        disabled={loadingMore}
        aria-busy={loadingMore}
        onClick={onGrow}
      >
        Show earlier commits
      </CompactButton>
    </div>
  );
}

function History({ threadId, from }: { threadId: string; from: string }) {
  const active = useActive();
  const { limit, grow } = useHistoryWindow(from);
  const query = useRpcQuery({
    contract: sourceControlContract,
    method: "baseHistory",
    input: { threadId, from, limit },
    enabled: active,
  });
  // A longer page is a new read: the shorter list stays until it lands.
  const [shown, setShown] = useState<{ from: string; commits: BaseCommit[] } | null>(null);
  const answer = query.data;
  const fresh = answer?.ok ? answer.value.commits : null;
  if (fresh && (shown?.from !== from || shown.commits !== fresh))
    setShown({ from, commits: fresh });
  const commits = fresh ?? (shown?.from === from ? shown.commits : null);
  const onRetry = () => void query.refetch();
  if (answer && !answer.ok) {
    return (
      <HistoryProblem
        message={`History unavailable. ${describeProblem(answer.problem)}`}
        onRetry={onRetry}
      />
    );
  }
  if (!commits) {
    return query.error ? (
      <HistoryProblem
        message={`History failed to load. ${query.error.message}`}
        onRetry={onRetry}
      />
    ) : (
      <div className="flex flex-col gap-2 px-3 py-2" aria-busy="true" aria-label="Loading history">
        <Skeleton className="h-3 w-64 max-w-full" />
        <Skeleton className="h-3 w-56 max-w-full" />
        <Skeleton className="h-3 w-60 max-w-full" />
      </div>
    );
  }
  const more = answer?.ok === true && answer.value.hasMore && limit < BASE_HISTORY_MAX;
  const pageError = fresh === null && query.error ? query.error.message : null;
  const loadingMore = fresh === null && !pageError && commits.length > 0;
  return (
    <>
      {commits.length === 0 ? (
        <EmptyState className="mx-3 my-2" messageClassName="m-0" message="No earlier commits." />
      ) : (
        <ul className="m-0 list-none p-0" aria-label="Before the common base">
          {commits.map((commit) => (
            <CommitRow key={commit.id} commit={commit} />
          ))}
        </ul>
      )}
      <HistoryFooter
        pageError={pageError}
        more={more}
        loadingMore={loadingMore}
        fetching={query.isFetching}
        onRetry={onRetry}
        onGrow={grow}
      />
    </>
  );
}

/** A folded card under the branches: the common base, and the target's history on request. */
export const BaseCard = memo(function BaseCard({
  threadId,
  target,
  className,
}: {
  threadId: string;
  target: Target & { base: NonNullable<Target["base"]> };
  className: string;
}) {
  const [open, setOpen] = useState(false);
  const { base } = target;
  return (
    <Collapsible asChild open={open} onOpenChange={setOpen}>
      <section className={className} aria-label="Common base" data-testid="sc-base-card">
        <header className="flex min-h-10 min-w-0 items-center px-3 py-2">
          <CollapsibleTrigger className={cx(DISCLOSURE, COARSE_ROW_CLASS)}>
            <DisclosureChevron open={open} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[13px] leading-5 font-semibold text-foreground">
                Common base
              </span>
              <span className="flex min-w-0 items-center gap-1 text-[11px] leading-4 text-muted-foreground">
                <span className="min-w-0 truncate" title={base.subject}>
                  {base.subject || "(no message)"}
                </span>
                <code
                  className="min-w-0 truncate font-mono"
                  translate="no"
                  title={`${shortId(base.id)} on ${target.ref}`}
                >
                  · {shortId(base.id)} on {target.ref}
                </code>
                {target.lastFetched ? (
                  <span className="shrink-0 whitespace-nowrap">
                    · fetched{" "}
                    <RelativeAge
                      every={30_000}
                      render={(now) => shortAge(target.lastFetched!, now)}
                    />
                  </span>
                ) : null}
              </span>
            </span>
          </CollapsibleTrigger>
        </header>
        <CollapsibleContent className="border-t border-border-hairline">
          <p className="m-0 px-3 pt-2 pb-1 text-[11px] leading-4 font-medium text-muted-foreground">
            Before the common base
          </p>
          <History threadId={threadId} from={base.id} />
        </CollapsibleContent>
      </section>
    </Collapsible>
  );
});
