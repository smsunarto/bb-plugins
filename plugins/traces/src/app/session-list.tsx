import { memo, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import type { TraceSession } from "../shared/model.ts";
import { useRpcQuery } from "./rpc.ts";
import { Empty, Pages, QueryError, moveSelection, providerLabel, shortDate } from "./controls.tsx";
import { Alert, AlertDescription } from "@bb-plugins/ui/alert";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Item, ItemContent, ItemTitle } from "@bb-plugins/ui/item";
const EMPTY_SESSIONS: TraceSession[] = [];

export const SessionList = memo(function SessionList({
  hostId,
  provider,
  query,
  nativeId,
  settled,
  selected,
  onSelect,
  onClear,
  onShowAll,
  listRef,
  onOpen,
  stacked,
  revision,
}: {
  hostId: string;
  provider?: string;
  query: string;
  nativeId?: string;
  /** False while the search box holds text the list has not queried yet. */
  settled: boolean;
  selected: TraceSession | null;
  onSelect: (session: TraceSession) => void;
  onClear: () => void;
  /** Widens a thread-scoped list to every session; absent when the list is not scoped. */
  onShowAll?: () => void;
  listRef: RefObject<HTMLElement | null>;
  onOpen: () => void;
  stacked: boolean;
  revision: number;
}) {
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const page = cursors.length - 1;
  const result = useRpcQuery(
    "sessions",
    { hostId, provider, query, nativeId, cursor: cursors[page], limit: 50 },
    { staleTime: 1000, gcTime: 0, retry: false },
  );
  const lastRevision = useRef(revision);
  const { refetch } = result;
  useEffect(() => {
    if (lastRevision.current !== revision) {
      lastRevision.current = revision;
      void refetch();
    }
  }, [revision, refetch]);
  const items = result.data?.items ?? EMPTY_SESSIONS;
  const complete = page === 0 && result.data !== undefined && !result.data.nextCursor;
  // The list re-keys on the settled query, so during the debounce it still shows the
  // previous results. Selecting from those would leave a session the new list lacks.
  useEffect(() => {
    if (!settled || result.data === undefined) return;
    if (selected && complete && !items.some((session) => session.id === selected.id)) onClear();
    else if (!stacked && !selected && items[0]) onSelect(items[0]);
  }, [settled, result.data, complete, stacked, items, selected, onSelect, onClear]);
  const selectedIndex = items.findIndex((session) => session.id === selected?.id);
  const selectIndex = (index: number) => {
    const session = items[index];
    if (session) {
      onSelect(session);
      listRef.current
        ?.querySelector<HTMLButtonElement>(`[data-row-index="${index}"]`)
        ?.focus({ preventScroll: false });
    }
  };
  return (
    <div className="tr-list-column">
      <div className="tr-column-heading">
        <span className="tr-column-label">Sessions</span>
        {result.data && (
          <Badge variant="count">
            {items.length}
            {result.data.nextCursor ? "+" : ""}
          </Badge>
        )}
      </div>
      {selected && selectedIndex < 0 && items.length > 0 && (
        <Alert role="none" className="mx-2 mt-2 w-auto">
          <AlertDescription>Current session is on another page.</AlertDescription>
        </Alert>
      )}
      {result.isPending ? (
        <Empty heading="Loading sessions…" />
      ) : result.error ? (
        <QueryError error={result.error} retry={() => void result.refetch()} />
      ) : items.length === 0 ? (
        <EmptySessions query={query} provider={provider} onShowAll={onShowAll} />
      ) : (
        <section
          ref={listRef}
          tabIndex={-1}
          className="tr-session-list flex flex-col gap-0.5 p-1"
          aria-label="Trace sessions"
        >
          {items.map((session, index) => (
            <Item asChild size="sm" key={session.id}>
              <button
                type="button"
                id={`tr-session-${session.id}`}
                data-row-index={index}
                aria-pressed={selected?.id === session.id}
                tabIndex={(selectedIndex < 0 ? index === 0 : selectedIndex === index) ? 0 : -1}
                onKeyDown={(event) => {
                  const next = moveSelection(event, selectedIndex, items.length);
                  if (next !== null) {
                    selectIndex(next);
                    event.stopPropagation();
                  }
                  if (event.key === "Enter") {
                    event.preventDefault();
                    selectIndex(index);
                    onOpen();
                  }
                }}
                onClick={() => {
                  onSelect(session);
                  if (stacked) onOpen();
                }}
              >
                <SessionContent session={session} />
              </button>
            </Item>
          ))}
        </section>
      )}
      <Pages
        hideSinglePage
        page={page}
        hasNext={Boolean(result.data?.nextCursor)}
        loading={result.isFetching}
        onPrevious={() => setCursors(cursors.slice(0, -1))}
        onNext={() => {
          if (result.data?.nextCursor) setCursors([...cursors, result.data.nextCursor]);
        }}
      />
    </div>
  );
});

function EmptySessions({
  query,
  provider,
  onShowAll,
}: {
  query: string;
  provider?: string;
  onShowAll?: () => void;
}) {
  if (onShowAll)
    return (
      <Empty heading="No session recorded for this thread">
        <p>Traces reads Claude Code and Codex sessions. This thread has none on this host.</p>
        <Button
          variant="outline"
          size="sm"
          className="mt-3 max-md:h-11 pointer-coarse:h-11"
          onClick={onShowAll}
        >
          Show all sessions
        </Button>
      </Empty>
    );
  if (query) return <Empty heading="No matching sessions">No session mentions “{query}”.</Empty>;
  if (provider)
    return (
      <Empty heading={`No ${providerLabel(provider)} sessions`}>
        Choose All providers, or add a {providerLabel(provider)} folder in Sources.
      </Empty>
    );
  return <Empty heading="No sessions yet">Add a session folder in Sources, then refresh.</Empty>;
}

const SessionContent = memo(function SessionContent({ session }: { session: TraceSession }) {
  const updatedAt = shortDate(session.updatedAt);
  return (
    <ItemContent>
      <ItemTitle>{session.title}</ItemTitle>
      <span className="tr-row-meta">
        <span>{providerLabel(session.provider)}</span>
        <span>{session.cwd?.split("/").findLast(Boolean) ?? "No workspace"}</span>
      </span>
      <span className="tr-row-meta">
        <time className="truncate" title={updatedAt}>
          {updatedAt}
        </time>
        <span className="tr-event-count">{session.eventCount.toLocaleString()} events</span>
      </span>
      {session.errorCount > 0 && (
        <Badge variant="danger" className="tr-error-count">
          {session.errorCount} {session.errorCount === 1 ? "error" : "errors"}
        </Badge>
      )}
    </ItemContent>
  );
});
