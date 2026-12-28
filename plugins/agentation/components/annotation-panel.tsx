// The review panel: everything the toolbar collected, in one place.
//
// The toolbar is good at pointing at a thing and bad at reading a backlog, so
// the panel owns the other half — triage across pages, assignment state, and
// the reply thread associated with each annotation.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useBbNavigate,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";

import { Alert, AlertAction, AlertDescription } from "@bb-plugins/ui/alert";
import { Badge, type BadgeProps } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { Card, CardContent } from "@bb-plugins/ui/card";
import { EmptyStatePanel } from "@bb-plugins/ui/empty-state";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@bb-plugins/ui/input-group";
import { Separator } from "@bb-plugins/ui/separator";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@bb-plugins/ui/toggle-group";
import { cn } from "@bb-plugins/ui/utils";
import { toggleFeedbackMode } from "../lib/feedback-toggle.ts";
import { broadcastType, sharedRequest } from "../lib/shared-request.ts";
import { annotationPlaceLabel, annotationTargetLabel } from "../lib/staging-display.ts";
import type { rpcContract } from "../server.ts";
import type {
  AnnotationRouting,
  AnnotationSeverity,
  AnnotationStatus,
  StoredAnnotation,
} from "../lib/afs.ts";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

const statusFilters = [
  { id: "open", label: "Open", statuses: ["pending", "acknowledged"], empty: "Nothing open." },
  { id: "resolved", label: "Resolved", statuses: ["resolved"], empty: "Nothing resolved yet." },
  { id: "dismissed", label: "Dismissed", statuses: ["dismissed"], empty: "Nothing dismissed." },
  { id: "all", label: "All", statuses: null, empty: "No annotations yet." },
] as const;

// Controls a phone user taps get Apple's 44px minimum; desktop keeps the kit's sizes.
const TOUCH_TARGET = "max-md:min-h-11 pointer-coarse:min-h-11";

type FilterId = (typeof statusFilters)[number]["id"];

type BadgeVariant = NonNullable<BadgeProps["variant"]>;

const statusBadge: Record<AnnotationStatus, BadgeVariant> = {
  pending: "warning",
  acknowledged: "info",
  resolved: "success",
  dismissed: "secondary",
};

const severityBadge: Record<AnnotationSeverity, BadgeVariant> = {
  blocking: "danger",
  important: "warning",
  suggestion: "outline",
};

const NO_ANNOTATIONS: StoredAnnotation[] = [];
const NO_ROUTINGS: Record<string, AnnotationRouting> = {};

function useAnnotations(filter: FilterId) {
  const rpc = useRpc<typeof rpcContract>();
  const [annotations, setAnnotations] = useState<StoredAnnotation[]>([]);
  const [routings, setRoutings] = useState<Record<string, AnnotationRouting>>({});
  // Which filter the list belongs to, so one filter's cards, or its empty
  // state, never show under another filter's tab.
  const [loadedFor, setLoadedFor] = useState<FilterId | null>(null);
  const hasLoaded = loadedFor === filter;
  const [failure, setFailure] = useState<{ filter: FilterId; message: string } | null>(null);
  // Coming back to a filter reads it again, without the failure from last time.
  if (failure !== null && failure.filter !== filter) setFailure(null);
  const requestSeq = useRef(0);

  const statuses = useMemo(
    () => statusFilters.find((entry) => entry.id === filter)?.statuses ?? null,
    [filter],
  );

  const refresh = useCallback(() => {
    const seq = ++requestSeq.current;
    return sharedRequest(`listAnnotations:${filter}`, () =>
      rpc.call("listAnnotations", {
        sessionId: null,
        statuses: statuses ? [...statuses] : null,
        pluginId: null,
      }),
    )
      .then((annotationResult) => {
        if (seq !== requestSeq.current) return undefined;
        setAnnotations(annotationResult.annotations);
        setRoutings(annotationResult.routings);
        setLoadedFor(filter);
        setFailure(null);
        return undefined;
      })
      .catch((cause: unknown) => {
        if (seq !== requestSeq.current) return;
        setFailure({ filter, message: cause instanceof Error ? cause.message : String(cause) });
      });
  }, [rpc, filter, statuses]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  /** Read again as if nothing had failed. */
  const retry = useCallback(() => {
    setFailure(null);
    return refresh();
  }, [refresh]);

  useEffect(
    () => () => {
      requestSeq.current += 1;
    },
    [],
  );

  // The toolbar's show/hide setting changes nothing listed here.
  useRealtime(
    "annotations",
    useCallback(
      (payload: unknown) => {
        if (broadcastType(payload) !== "config") void retry();
      },
      [retry],
    ),
  );
  useReconnectRefresh(retry);

  /** Show a card's own change at once. The broadcast that change sends
   *  refreshes the list again, which settles anything this misses. */
  const apply = useCallback(
    ({ annotationId, annotation, deleted, routing }: CardUpdate) => {
      const filtered: readonly string[] | null = statuses;
      const hidden =
        deleted === true ||
        (annotation !== undefined && filtered !== null && !filtered.includes(annotation.status));
      if (hidden) {
        setAnnotations((current) => current.filter((entry) => entry.id !== annotationId));
      } else if (annotation !== undefined) {
        setAnnotations((current) =>
          current.map((entry) => (entry.id === annotationId ? annotation : entry)),
        );
      }
      if (routing !== undefined) {
        setRoutings((current) => {
          const next = { ...current };
          if (routing === null) delete next[annotationId];
          else next[annotationId] = routing;
          return next;
        });
      }
    },
    [statuses],
  );

  return {
    annotations: hasLoaded ? annotations : NO_ANNOTATIONS,
    routings: hasLoaded ? routings : NO_ROUTINGS,
    hasLoaded,
    error: failure?.message ?? null,
    retry,
    apply,
  };
}

/** Titles fetched so far; `null` marks a thread bb could not read. */
type ThreadTitles = Readonly<Record<string, string | null>>;

/**
 * Thread titles for the headings and assignment badges, fetched after the list
 * renders so a slow thread lookup never holds the annotations back. Each id is
 * asked for once per panel mount.
 */
function useThreadTitles(threadIds: readonly string[]): ThreadTitles {
  const rpc = useRpc<typeof rpcContract>();
  const [titles, setTitles] = useState<ThreadTitles>({});
  const requested = useRef(new Set<string>());
  const key = [...new Set(threadIds)].sort().join(",");

  useEffect(() => {
    // The RPC takes at most 100 ids; any beyond wait for the next change.
    const missing = key
      .split(",")
      .filter((id) => id && !requested.current.has(id))
      .slice(0, 100);
    if (missing.length === 0) return;
    for (const id of missing) requested.current.add(id);
    // A title is a fact about the thread, so a late answer is still right
    // after the list moves on; nothing here is superseded.
    rpc
      .call("resolveThreadTitles", { threadIds: missing })
      .then(({ threadTitles }) => {
        setTitles((current) => {
          const next: Record<string, string | null> = { ...current };
          for (const id of missing) next[id] = threadTitles[id] ?? null;
          return next;
        });
        return undefined;
      })
      .catch(() => {
        // Settle the headings as unavailable rather than shimmer forever, and
        // ask again the next time the set of threads changes.
        for (const id of missing) requested.current.delete(id);
        setTitles((current) => {
          const next: Record<string, string | null> = { ...current };
          for (const id of missing) next[id] ??= null;
          return next;
        });
      });
  }, [key, rpc]);

  return titles;
}

/** What one card's action changed, from that action's own answer. */
type CardUpdate = {
  annotationId: string;
  annotation?: StoredAnnotation;
  deleted?: true;
  routing?: AnnotationRouting | null;
};

/** Broadcasts sent while realtime was down are lost, so re-read on reconnect. */
function useReconnectRefresh(refresh: () => Promise<void>): void {
  const connection = useRealtimeConnectionState();
  const previous = useRef(connection);
  useEffect(() => {
    if (previous.current !== "connected" && connection === "connected") void refresh();
    previous.current = connection;
  }, [connection, refresh]);
}

type AnnotationAction = "acknowledge" | "resolve" | "dismiss" | "reopen" | "delete";

/** Null while the assigned thread's title is still loading. */
function routingLabel(routing: AnnotationRouting, threadTitles: ThreadTitles): string | null {
  if (routing.state !== "assigned") return routing.state;
  const title = threadTitles[routing.threadId];
  if (title === undefined) return null;
  return title ? `sent to ${title}` : "sent to a thread";
}

function AnnotationBadges({
  annotation,
  routing,
  threadTitles,
}: {
  annotation: StoredAnnotation;
  routing: AnnotationRouting | undefined;
  threadTitles: ThreadTitles;
}) {
  const destination = routing ? routingLabel(routing, threadTitles) : null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Badge variant="outline" className="min-w-0 max-w-full font-mono">
        <span className="truncate" title={annotation.element}>
          {annotationTargetLabel(annotation.element)}
        </span>
      </Badge>
      <Badge variant={statusBadge[annotation.status]}>{annotation.status}</Badge>
      {routing ? (
        <Badge
          variant={routing.state === "assigned" ? "info" : "outline"}
          className="min-w-0 max-w-full"
        >
          {destination === null ? (
            <>
              sent to
              <Skeleton className="h-3 w-24" aria-label="Loading thread title" />
            </>
          ) : (
            <span className="truncate" title={destination}>
              {destination}
            </span>
          )}
        </Badge>
      ) : null}
      {annotation.severity ? (
        <Badge variant={severityBadge[annotation.severity]}>{annotation.severity}</Badge>
      ) : null}
      {annotation.intent ? <Badge variant="outline">{annotation.intent}</Badge> : null}
    </div>
  );
}

function DetailRow({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="flex min-w-0 gap-1">
      <dt className="shrink-0 font-medium">{label}:</dt>
      <dd className={cn("min-w-0 break-words", mono && "font-mono")}>{value}</dd>
    </div>
  );
}

/** What an agent needs to find the element; folded away from a person reading the backlog. */
function AnnotationDetails({ annotation }: { annotation: StoredAnnotation }) {
  return (
    <details className="group/details mt-2 text-xs text-muted-foreground">
      <summary
        className={cn(
          "inline-flex cursor-pointer list-none items-center gap-1 rounded-sm select-none hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden",
          TOUCH_TARGET,
        )}
      >
        <span
          aria-hidden="true"
          className="inline-block transition-transform group-open/details:rotate-90"
        >
          ›
        </span>
        Details
      </summary>
      <dl className="mt-1 flex flex-col gap-1">
        <DetailRow
          label="Owner"
          value={
            annotation.bb.pluginId
              ? `${annotation.bb.pluginId} plugin${annotation.bb.surface ? ` · ${annotation.bb.surface}` : ""}`
              : "bb shell"
          }
        />
        {annotation.selectedText ? (
          <DetailRow label="Selected" value={`“${annotation.selectedText}”`} />
        ) : null}
        <DetailRow label="Selector" value={annotation.elementPath} mono />
        {annotation.reactComponents ? (
          <DetailRow label="React" value={annotation.reactComponents} mono />
        ) : null}
        {annotation.sourceFile ? (
          <DetailRow label="Source" value={annotation.sourceFile} mono />
        ) : null}
      </dl>
    </details>
  );
}

function AnnotationThread({ thread }: { thread: StoredAnnotation["thread"] }) {
  if (thread.length === 0) return null;
  return (
    <div className="mt-2 flex gap-3">
      <Separator orientation="vertical" />
      <ul className="flex min-w-0 flex-1 flex-col gap-1">
        {thread.map((message) => (
          <li key={message.id} className="text-xs wrap-anywhere">
            <span
              className={cn(
                "font-medium",
                message.role === "agent" ? "text-primary" : "text-muted-foreground",
              )}
            >
              {message.role}
            </span>
            <span className="text-foreground"> {message.content}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function AnnotationActions({
  annotation,
  assigned,
  isClosed,
  isBusy,
  onMutate,
  onRestage,
  onOpenThread,
}: {
  annotation: StoredAnnotation;
  assigned: Extract<AnnotationRouting, { state: "assigned" }> | null;
  isClosed: boolean;
  isBusy: boolean;
  onMutate: (action: AnnotationAction) => void;
  onRestage: () => void;
  onOpenThread: (threadId: string) => void;
}) {
  const sourceThreadId =
    annotation.bb.threadId && annotation.bb.threadId !== assigned?.threadId
      ? annotation.bb.threadId
      : null;

  return (
    <div className="mt-3 flex flex-wrap items-center gap-2">
      {!isClosed ? (
        <>
          <Button
            size="sm"
            variant="outline"
            className={TOUCH_TARGET}
            disabled={isBusy}
            onClick={() => onMutate("resolve")}
          >
            Resolve
          </Button>
          <Button
            size="sm"
            variant="ghost"
            className={TOUCH_TARGET}
            disabled={isBusy}
            onClick={() => onMutate("dismiss")}
          >
            Dismiss
          </Button>
        </>
      ) : (
        <Button
          size="sm"
          variant="outline"
          className={TOUCH_TARGET}
          disabled={isBusy}
          onClick={() => onMutate("reopen")}
        >
          Reopen
        </Button>
      )}
      {assigned ? (
        <Button
          size="sm"
          variant="ghost"
          className={TOUCH_TARGET}
          onClick={() => onOpenThread(assigned.threadId)}
        >
          Open assigned thread
        </Button>
      ) : null}
      {sourceThreadId ? (
        <Button
          size="sm"
          variant="ghost"
          className={TOUCH_TARGET}
          onClick={() => onOpenThread(sourceThreadId)}
        >
          Open source thread
        </Button>
      ) : null}
      {!isClosed && assigned ? (
        <Button
          size="sm"
          variant="ghost"
          className={TOUCH_TARGET}
          disabled={isBusy}
          onClick={onRestage}
        >
          Stage again
        </Button>
      ) : null}
      {/* Delete is permanent, so it sits apart from the recoverable actions and reads as danger. */}
      <Button
        size="sm"
        variant="ghost"
        tone="danger"
        className={cn("ml-auto", TOUCH_TARGET)}
        disabled={isBusy}
        onClick={() => onMutate("delete")}
      >
        Delete
      </Button>
    </div>
  );
}

function AnnotationReplyForm({
  isBusy,
  reply,
  onReplyChange,
  onSubmit,
}: {
  isBusy: boolean;
  reply: string;
  onReplyChange: (value: string) => void;
  onSubmit: (message: string) => void;
}) {
  return (
    <form
      className="mt-2"
      onSubmit={(event) => {
        event.preventDefault();
        const message = reply.trim();
        if (message.length === 0) return;
        onSubmit(message);
      }}
    >
      <InputGroup data-disabled={isBusy} className={TOUCH_TARGET}>
        <InputGroupInput
          value={reply}
          aria-label="Reply in the assigned thread"
          placeholder="Reply in the assigned thread…"
          disabled={isBusy}
          onChange={(event) => onReplyChange(event.target.value)}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            type="submit"
            className={TOUCH_TARGET}
            disabled={isBusy || reply.trim().length === 0}
          >
            Reply
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </form>
  );
}

function AnnotationCard({
  annotation,
  routing,
  threadTitles,
  rpc,
  onChanged,
}: {
  annotation: StoredAnnotation;
  routing: AnnotationRouting | undefined;
  threadTitles: ThreadTitles;
  rpc: Rpc;
  onChanged: (update: CardUpdate) => void;
}) {
  const navigate = useBbNavigate();
  const [reply, setReply] = useState("");
  const [isBusy, setIsBusy] = useState(false);

  const run = async (work: () => Promise<Omit<CardUpdate, "annotationId">>, failure: string) => {
    setIsBusy(true);
    try {
      onChanged({ annotationId: annotation.id, ...(await work()) });
    } catch (cause) {
      toast.error(failure, {
        description: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      setIsBusy(false);
    }
  };

  const mutate = (action: AnnotationAction) =>
    void run(async () => {
      const result = await rpc.call("mutateAnnotation", {
        annotationId: annotation.id,
        action,
        note: null,
      });
      if (result.deleted) return { deleted: true as const };
      return result.annotation ? { annotation: result.annotation } : {};
    }, `Could not ${action} the annotation`);

  const restage = () =>
    void run(async () => {
      const result = await rpc.call("restageAnnotation", {
        annotationId: annotation.id,
      });
      return { routing: result.routing };
    }, "Could not stage the annotation again");

  const submitReply = (message: string) =>
    void run(async () => {
      const result = await rpc.call("replyToAnnotation", {
        annotationId: annotation.id,
        message,
      });
      setReply("");
      return result.annotation ? { annotation: result.annotation } : {};
    }, "Could not post the reply");

  const isClosed = annotation.status === "resolved" || annotation.status === "dismissed";
  const assigned = routing?.state === "assigned" ? routing : null;

  return (
    <Card size="xs">
      <CardContent>
        {/* The person's own words lead; a closed item steps back to muted ink, not opacity. */}
        <p
          className={cn(
            "text-sm break-words whitespace-pre-wrap",
            isClosed ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {annotation.comment}
        </p>

        <div className="mt-2">
          <AnnotationBadges annotation={annotation} routing={routing} threadTitles={threadTitles} />
        </div>

        <AnnotationThread thread={annotation.thread} />

        {annotation.resolution ? (
          <p className="mt-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">
              {annotation.status === "resolved" ? "Outcome" : "Agent note"}:
            </span>{" "}
            {annotation.resolution}
          </p>
        ) : null}

        <AnnotationDetails annotation={annotation} />

        <AnnotationActions
          annotation={annotation}
          assigned={assigned}
          isClosed={isClosed}
          isBusy={isBusy}
          onMutate={mutate}
          onRestage={restage}
          onOpenThread={(threadId) => navigate.toThread(threadId)}
        />

        {assigned ? (
          <AnnotationReplyForm
            isBusy={isBusy}
            reply={reply}
            onReplyChange={setReply}
            onSubmit={submitReply}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

function PanelEmptyState({ filter }: { filter: FilterId }) {
  const line = statusFilters.find((entry) => entry.id === filter)?.empty;
  const teaches = filter === "open" || filter === "all";
  return (
    <EmptyStatePanel className="flex flex-col items-center gap-1">
      <p className="text-sm text-foreground">{line}</p>
      {teaches ? (
        <>
          <p className="max-w-prose text-xs text-muted-foreground">
            Click any element in bb, including one a plugin draws, and say what should change. Your
            note waits as a chip in every thread's composer until you send it.
          </p>
          <Button
            size="sm"
            variant="outline"
            className={cn("mt-2", TOUCH_TARGET)}
            onClick={() => void toggleFeedbackMode()}
          >
            Start annotating
          </Button>
        </>
      ) : null}
    </EmptyStatePanel>
  );
}

/** One annotated page, headed by where it was: a thread's title or the route's label. */
function SessionGroup({
  annotations,
  routings,
  threadTitles,
  rpc,
  onChanged,
}: {
  annotations: [StoredAnnotation, ...StoredAnnotation[]];
  routings: Record<string, AnnotationRouting>;
  threadTitles: ThreadTitles;
  rpc: Rpc;
  onChanged: (update: CardUpdate) => void;
}) {
  const heading = annotationPlaceLabel(annotations[0].bb, threadTitles);
  const count = annotations.length;
  return (
    <section className="flex flex-col gap-2">
      <header className="flex items-center justify-between gap-2">
        {heading === null ? (
          <Skeleton className="h-4 w-40" aria-label="Loading thread title" />
        ) : (
          <h2 className="truncate text-sm font-medium text-foreground">{heading}</h2>
        )}
        <Badge variant="count">
          {count} annotation{count === 1 ? "" : "s"}
        </Badge>
      </header>
      <div className="flex flex-col gap-2">
        {annotations.map((annotation) => (
          <AnnotationCard
            key={annotation.id}
            annotation={annotation}
            routing={routings[annotation.id]}
            threadTitles={threadTitles}
            rpc={rpc}
            onChanged={onChanged}
          />
        ))}
      </div>
    </section>
  );
}

export function AnnotationPanel() {
  const rpc = useRpc<typeof rpcContract>();
  const [filter, setFilter] = useState<FilterId>("open");
  const { annotations, routings, hasLoaded, error, retry, apply } = useAnnotations(filter);

  const grouped = useMemo(() => {
    const bySession = new Map<string, [StoredAnnotation, ...StoredAnnotation[]]>();
    for (const annotation of annotations) {
      const bucket = bySession.get(annotation.sessionId);
      if (bucket) bucket.push(annotation);
      else bySession.set(annotation.sessionId, [annotation]);
    }
    return [...bySession.entries()];
  }, [annotations]);

  const threadIds = useMemo(
    () => [
      ...annotations.flatMap((annotation) =>
        annotation.bb.threadId ? [annotation.bb.threadId] : [],
      ),
      ...Object.values(routings).flatMap((routing) =>
        routing.state === "assigned" ? [routing.threadId] : [],
      ),
    ],
    [annotations, routings],
  );
  const threadTitles = useThreadTitles(threadIds);
  const anyStaged = annotations.some(
    (annotation) =>
      routings[annotation.id]?.state === "staged" &&
      (annotation.status === "pending" || annotation.status === "acknowledged"),
  );

  const errorAlert = error ? (
    <Alert variant="destructive" role="alert">
      <AlertDescription className="pr-20">
        {hasLoaded ? "Could not refresh annotations: " : "Could not load annotations: "}
        {error}
      </AlertDescription>
      <AlertAction>
        <Button size="sm" variant="outline" className={TOUCH_TARGET} onClick={() => void retry()}>
          Retry
        </Button>
      </AlertAction>
    </Alert>
  ) : null;

  return (
    // Under bb Monokai on a phone the page runs under the home indicator and pads its end by it.
    <div className="h-[calc(100%+var(--plugin-page-bottom-inset,0px))] mb-[calc(-1*var(--plugin-page-bottom-inset,0px))] pb-[var(--plugin-page-bottom-inset,0px)] overflow-y-auto">
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-4 p-4 md:p-5">
        <ToggleGroup
          type="single"
          size="sm"
          value={filter}
          onValueChange={(value) => {
            if (value) setFilter(value as FilterId);
          }}
          aria-label="Filter annotations"
          className="flex-wrap justify-start"
        >
          {statusFilters.map((entry) => (
            <ToggleGroupItem
              key={entry.id}
              value={entry.id}
              className={cn("min-w-11 px-3 max-[360px]:px-1.5", TOUCH_TARGET)}
            >
              {entry.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>

        {errorAlert}

        {anyStaged ? (
          <p className="text-xs text-muted-foreground">
            Staged notes wait as an annotations chip in every thread's composer. Send one from there
            to discuss it with an agent.
          </p>
        ) : null}

        {/* Nothing loaded for this filter: a skeleton while it loads, only the alert if it failed. */}
        {!hasLoaded ? (
          error ? null : (
            <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading annotations">
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          )
        ) : grouped.length === 0 ? (
          <PanelEmptyState filter={filter} />
        ) : (
          grouped.map(([sessionId, sessionAnnotations]) => (
            <SessionGroup
              key={sessionId}
              annotations={sessionAnnotations}
              routings={routings}
              threadTitles={threadTitles}
              rpc={rpc}
              onChanged={apply}
            />
          ))
        )}
      </div>
    </div>
  );
}

/** Rendered by the host into the shared panel title bar. */
export function AnnotationPanelHeader() {
  const rpc = useRpc<typeof rpcContract>();
  const [pending, setPending] = useState(0);

  const load = useCallback(
    () =>
      sharedRequest("getConfig", () => rpc.call("getConfig"))
        // Matches the Open filter, which lists acknowledged items too.
        .then((result) => setPending(result.counts.pending + result.counts.acknowledged))
        .catch(() => {
          // Keep the last count visible while the connection recovers.
        }),
    [rpc],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Routing moves annotations between threads but changes no status count.
  useRealtime(
    "annotations",
    useCallback(
      (payload: unknown) => {
        if (broadcastType(payload) !== "routing") void load();
      },
      [load],
    ),
  );
  useReconnectRefresh(load);

  return (
    <div className="flex items-center gap-2">
      {pending > 0 ? <Badge variant="count">{pending} open</Badge> : null}
    </div>
  );
}

/** Rendered under the declarative settings form on the plugin's detail page. */
export function AgentationSettingsSection() {
  return (
    <div className="flex flex-col gap-2 text-sm text-muted-foreground">
      <p>
        The toolbar mounts over the whole bb app, so it can annotate the shell and any plugin
        surface. Elements drawn by a plugin are attributed to that plugin automatically.
      </p>
      <p>
        Turn on annotating from the sidebar footer, the command palette, or Ctrl/Cmd+Shift+F, then
        click any element and write a note. New notes wait as an annotations chip in every thread's
        composer: send them to that thread, or mention them in a message.
      </p>
      <p>
        The agent that receives a note can reply, resolve, or dismiss it, and this page tracks each
        one. Resolving a note removes its marker from every open bb window.
      </p>
    </div>
  );
}
