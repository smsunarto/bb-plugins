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

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { EmptyStatePanel } from "@/components/ui/empty-state";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { broadcastType, sharedRequest } from "@/lib/shared-request.ts";
import type { rpcContract } from "@/server.ts";
import type {
  AnnotationRouting,
  AnnotationSeverity,
  AnnotationStatus,
  SessionSummary,
  StoredAnnotation,
} from "@/lib/afs.ts";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;

const statusFilters = [
  { id: "open", label: "Open", statuses: ["pending", "acknowledged"] },
  { id: "resolved", label: "Resolved", statuses: ["resolved"] },
  { id: "dismissed", label: "Dismissed", statuses: ["dismissed"] },
  { id: "all", label: "All", statuses: null },
] as const;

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

function useAnnotations(filter: FilterId) {
  const rpc = useRpc<typeof rpcContract>();
  const [annotations, setAnnotations] = useState<StoredAnnotation[]>([]);
  const [routings, setRoutings] = useState<Record<string, AnnotationRouting>>({});
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestSeq = useRef(0);

  const statuses = useMemo(
    () => statusFilters.find((entry) => entry.id === filter)?.statuses ?? null,
    [filter],
  );

  const refresh = useCallback(() => {
    const seq = ++requestSeq.current;
    return Promise.all([
      sharedRequest(`listAnnotations:${statuses?.join(",") ?? "all"}`, () =>
        rpc.call("listAnnotations", {
          sessionId: null,
          statuses: statuses ? [...statuses] : null,
          pluginId: null,
        }),
      ),
      sharedRequest("listSessions", () => rpc.call("listSessions", { status: null })),
    ])
      .then(([annotationResult, sessionResult]) => {
        if (seq !== requestSeq.current) return undefined;
        setAnnotations(annotationResult.annotations);
        setRoutings(annotationResult.routings);
        setSessions(sessionResult.sessions);
        setError(null);
        return undefined;
      })
      .catch((cause: unknown) => {
        if (seq !== requestSeq.current) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (seq !== requestSeq.current) return;
        setIsLoading(false);
      });
  }, [rpc, statuses]);

  useEffect(() => {
    void refresh();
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
        if (broadcastType(payload) !== "config") void refresh();
      },
      [refresh],
    ),
  );
  useReconnectRefresh(refresh);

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

  return { annotations, routings, sessions, isLoading, error, apply };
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

function AnnotationBadges({
  annotation,
  routing,
}: {
  annotation: StoredAnnotation;
  routing: AnnotationRouting | undefined;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="font-mono text-xs text-foreground">{annotation.element}</span>
      <Badge variant={statusBadge[annotation.status]}>{annotation.status}</Badge>
      {routing ? (
        <Badge variant={routing.state === "assigned" ? "info" : "secondary"}>
          {routing.state === "assigned" ? `assigned: ${routing.threadId}` : routing.state}
        </Badge>
      ) : null}
      {annotation.severity ? (
        <Badge variant={severityBadge[annotation.severity]}>{annotation.severity}</Badge>
      ) : null}
      {annotation.intent ? <Badge variant="outline">{annotation.intent}</Badge> : null}
      <Badge variant="outline">
        {annotation.bb.pluginId ? `plugin: ${annotation.bb.pluginId}` : "bb shell"}
      </Badge>
      {annotation.bb.surface ? <Badge variant="outline">{annotation.bb.surface}</Badge> : null}
    </div>
  );
}

function AnnotationDetails({ annotation }: { annotation: StoredAnnotation }) {
  return (
    <dl className="mt-2 flex flex-col gap-1 text-[11px] text-muted-foreground">
      <div className="truncate">
        <dt className="inline font-medium">Selector: </dt>
        <dd className="inline font-mono">{annotation.elementPath}</dd>
      </div>
      {annotation.reactComponents ? (
        <div className="truncate">
          <dt className="inline font-medium">React: </dt>
          <dd className="inline font-mono">{annotation.reactComponents}</dd>
        </div>
      ) : null}
      {annotation.sourceFile ? (
        <div className="truncate">
          <dt className="inline font-medium">Source: </dt>
          <dd className="inline font-mono">{annotation.sourceFile}</dd>
        </div>
      ) : null}
      {annotation.selectedText ? (
        <div className="truncate">
          <dt className="inline font-medium">Selected: </dt>
          <dd className="inline">“{annotation.selectedText}”</dd>
        </div>
      ) : null}
    </dl>
  );
}

function AnnotationThread({ thread }: { thread: StoredAnnotation["thread"] }) {
  if (thread.length === 0) return null;
  return (
    <div className="mt-2 flex gap-3">
      <Separator orientation="vertical" />
      <ul className="flex min-w-0 flex-1 flex-col gap-1">
        {thread.map((message) => (
          <li key={message.id} className="text-xs">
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
          <Button size="sm" variant="outline" disabled={isBusy} onClick={() => onMutate("resolve")}>
            Resolve
          </Button>
          <Button size="sm" variant="ghost" disabled={isBusy} onClick={() => onMutate("dismiss")}>
            Dismiss
          </Button>
        </>
      ) : (
        <Button size="sm" variant="outline" disabled={isBusy} onClick={() => onMutate("reopen")}>
          Reopen
        </Button>
      )}
      <Button size="sm" variant="ghost" disabled={isBusy} onClick={() => onMutate("delete")}>
        Delete
      </Button>
      {assigned ? (
        <Button size="sm" variant="ghost" onClick={() => onOpenThread(assigned.threadId)}>
          Open assigned thread
        </Button>
      ) : null}
      {sourceThreadId ? (
        <Button size="sm" variant="ghost" onClick={() => onOpenThread(sourceThreadId)}>
          Open source thread
        </Button>
      ) : null}
      {!isClosed && assigned ? (
        <Button size="sm" variant="ghost" disabled={isBusy} onClick={onRestage}>
          Stage again
        </Button>
      ) : null}
    </div>
  );
}

function AnnotationReplyForm({
  assigned,
  isBusy,
  reply,
  onReplyChange,
  onSubmit,
}: {
  assigned: boolean;
  isBusy: boolean;
  reply: string;
  onReplyChange: (value: string) => void;
  onSubmit: (message: string) => void;
}) {
  const disabled = !assigned || isBusy;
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
      <InputGroup data-disabled={disabled}>
        <InputGroupInput
          value={reply}
          placeholder={
            assigned
              ? "Reply in the assigned thread…"
              : "Send this annotation to a thread before replying"
          }
          disabled={disabled}
          onChange={(event) => onReplyChange(event.target.value)}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupButton type="submit" disabled={disabled || reply.trim().length === 0}>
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
  rpc,
  onChanged,
}: {
  annotation: StoredAnnotation;
  routing: AnnotationRouting | undefined;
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
    <Card size="xs" className={cn(isClosed && "opacity-60")}>
      <CardContent>
        <AnnotationBadges annotation={annotation} routing={routing} />

        <p className="mt-2 text-sm text-foreground">{annotation.comment}</p>

        <AnnotationDetails annotation={annotation} />
        <AnnotationThread thread={annotation.thread} />

        {annotation.resolution ? (
          <p className="mt-2 text-xs text-muted-foreground">
            <span className="font-medium">Outcome:</span> {annotation.resolution}
          </p>
        ) : null}

        <AnnotationActions
          annotation={annotation}
          assigned={assigned}
          isClosed={isClosed}
          isBusy={isBusy}
          onMutate={mutate}
          onRestage={restage}
          onOpenThread={(threadId) => navigate.toThread(threadId)}
        />

        <AnnotationReplyForm
          assigned={assigned !== null}
          isBusy={isBusy}
          reply={reply}
          onReplyChange={setReply}
          onSubmit={submitReply}
        />
      </CardContent>
    </Card>
  );
}

export function AnnotationPanel() {
  const rpc = useRpc<typeof rpcContract>();
  const [filter, setFilter] = useState<FilterId>("open");
  const { annotations, routings, sessions, isLoading, error, apply } = useAnnotations(filter);

  const grouped = useMemo(() => {
    const bySession = new Map<string, StoredAnnotation[]>();
    for (const annotation of annotations) {
      const bucket = bySession.get(annotation.sessionId);
      if (bucket) bucket.push(annotation);
      else bySession.set(annotation.sessionId, [annotation]);
    }
    return [...bySession.entries()];
  }, [annotations]);

  const sessionsById = useMemo(
    () => new Map(sessions.map((session) => [session.id, session])),
    [sessions],
  );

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
            <ToggleGroupItem key={entry.id} value={entry.id} className="px-3">
              {entry.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>

        {error ? (
          <Alert variant="destructive" role="none">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        ) : isLoading ? (
          <div className="flex flex-col gap-2" aria-busy="true" aria-label="Loading annotations">
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : grouped.length === 0 ? (
          <EmptyStatePanel>
            <p className="text-sm text-foreground">No annotations here yet.</p>
            <p className="mt-1 text-xs text-muted-foreground">
              Open Agentation from the sidebar footer, click any element — including one drawn by a
              plugin — and describe what should change.
            </p>
          </EmptyStatePanel>
        ) : (
          grouped.map(([sessionId, sessionAnnotations]) => {
            const session = sessionsById.get(sessionId);
            return (
              <section key={sessionId} className="flex flex-col gap-2">
                <header className="flex items-center justify-between gap-2">
                  <h2 className="truncate text-sm font-medium text-foreground">
                    {session?.route ?? sessionId}
                  </h2>
                  <Badge variant="count">
                    {sessionAnnotations.length} annotation
                    {sessionAnnotations.length === 1 ? "" : "s"}
                  </Badge>
                </header>
                <div className="flex flex-col gap-2">
                  {sessionAnnotations.map((annotation) => (
                    <AnnotationCard
                      key={annotation.id}
                      annotation={annotation}
                      routing={routings[annotation.id]}
                      rpc={rpc}
                      onChanged={apply}
                    />
                  ))}
                </div>
              </section>
            );
          })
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
        .then((result) => setPending(result.counts.pending))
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
        New annotations enter a shared staging area. Every open thread shows the staged batch above
        its composer, where you can assign the batch to that thread.
      </p>
      <p>
        Agents read assigned feedback with the <code>agentation_*</code> tools or{" "}
        <code>bb agentation pending</code>. Resolving an annotation removes its marker from every
        open bb window.
      </p>
    </div>
  );
}
