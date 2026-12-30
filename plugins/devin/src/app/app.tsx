import { useCallback, useEffect, useRef, useState } from "react";
import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import {
  definePluginApp,
  experimental_copyToClipboard,
  experimental_useThread as useThread,
  useComposer,
  useRealtimeConnectionState,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import type { PluginBrowserBbSdk } from "@get-bb/plugin-sdk/app";
import { DEVIN_LOGO_PATHS, DEVIN_LOGO_VIEW_BOX } from "../shared/devin-brand.ts";
import { cloudSessionSettled, DEVIN_PROVIDER_ID } from "../shared/devin.ts";
import { Badge } from "@bb-plugins/ui/badge";
import { Button } from "@bb-plugins/ui/button";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
} from "@bb-plugins/ui/input-group";
import { Toggle } from "@bb-plugins/ui/toggle";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@bb-plugins/ui/tooltip";
import { queryClient } from "./query.ts";
import { queryKey, useRpcMutation, useRpcQuery } from "./rpc.ts";
import { ArchiveNotices } from "./archive-notices.tsx";
import {
  CLOUD_PILL,
  DraftCloud,
  SyncedBanner,
  useCloudStatus,
  useSyncedSession,
} from "./cloud.tsx";
import { CLOUD_PROVIDER_ID } from "../shared/cloud.ts";
import "./devin.css";

/** Only this toggle and a thread's first command change the armed intent, and
 *  both mark it stale, so a read stays good across remounts for this long. */
const CLOUD_INTENT_STALE_MS = 60_000;

type ThreadChange = Parameters<
  Extract<Parameters<PluginBrowserBbSdk["subscribe"]>[0], { event: "thread:changed" }>["callback"]
>[0];

/** Thread changes that can move the banner. A turn starting follows the first
 *  command, which claims the thread's target, and the bridge appends
 *  `thread/identity` once Devin Cloud names the session. */
function movesCloudSession(event: ThreadChange): boolean {
  if (event.changes.includes("status-changed")) return true;
  if (!event.changes.includes("events-appended")) return false;
  const types = event.metadata?.eventTypes;
  return types === undefined || types.includes("thread/identity");
}

/**
 * The banner's view of a thread's Cloud session, refreshed by the thread's own
 * changes instead of a timer. Once settled it neither refetches nor listens.
 * Changes missed while realtime was down are reconciled on reconnect, and a
 * submit from this composer re-reads it in case its turn claimed the target.
 */
function useCloudSession(threadId: string) {
  const sdk = useSdk();
  const connection = useRealtimeConnectionState();
  const composer = useComposer();
  const session = useRpcQuery(
    "cloudSession",
    { threadId },
    {
      staleTime: (query) => {
        const data = query.state.data;
        return data !== undefined && cloudSessionSettled(data) ? Infinity : 0;
      },
    },
  );
  const queryClient = useQueryClient();
  const live = session.data === undefined || !cloudSessionSettled(session.data);
  const { refetch } = session;
  // Panes showing the same thread share one fetch per change. A read already
  // in flight may predate the change, so it gets one follow-up after it.
  const refresh = useCallback(() => {
    const key = queryKey("cloudSession", { threadId });
    const inFlight = queryClient.getQueryState(key)?.fetchStatus === "fetching";
    const read = refetch({ cancelRefetch: false });
    if (inFlight) void read.then(() => refetch({ cancelRefetch: false }));
  }, [queryClient, threadId, refetch]);

  useEffect(() => {
    if (!live) return;
    return sdk.subscribe({
      event: "thread:changed",
      threadId,
      callback: (event) => {
        if (event.id === threadId && movesCloudSession(event)) refresh();
      },
    });
  }, [sdk, threadId, live, refresh]);

  const lastConnection = useRef(connection);
  useEffect(() => {
    const previous = lastConnection.current;
    lastConnection.current = connection;
    if (live && connection === "connected" && previous !== "connected") refresh();
  }, [connection, live, refresh]);

  useEffect(() => {
    if (!live) return;
    return composer.onSubmitted(() => refresh());
  }, [composer, live, refresh]);

  return session.data;
}

export function DevinIcon({ className = "devin-cloud-logo" }: { className?: string }) {
  return (
    <svg aria-hidden="true" className={className} viewBox={DEVIN_LOGO_VIEW_BOX}>
      {DEVIN_LOGO_PATHS.map((path) => (
        <path d={path} fill="currentColor" key={path} />
      ))}
    </svg>
  );
}

function CloudMark() {
  return (
    <span className="inline-flex shrink-0 items-center text-muted-foreground" title="Devin Cloud">
      <span className="sr-only">Devin Cloud</span>
      <DevinIcon />
    </span>
  );
}

export function CloudRowMark({ thread }: { thread: { providerId: string } }) {
  return thread.providerId === CLOUD_PROVIDER_ID ? <CloudMark /> : null;
}

export function CloudThreadMark({ threadId }: { threadId: string }) {
  const { data } = useSyncedSession(threadId);
  if (data?.access !== "assigned-away") return <CloudMark />;
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted-foreground"
      title="Saved history only. Sync resumes if this session is assigned to you again."
    >
      <DevinIcon />
      Reassigned
    </span>
  );
}

const cloudIcon = {
  providerKind: "agent",
  providerId: CLOUD_PROVIDER_ID,
  icon: DevinIcon,
  threadHeader: CloudThreadMark,
} as const;

/** A press, or the new thread's first command consuming an armed intent,
 *  outdates the cached read, so the toggle's next appearance asks again. */
function markIntentStale(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: queryKey("cloudIntent"), refetchType: "none" });
}

/** Whole minutes left on an armed intent, rounded up so it never reads 0 while still armed. */
function minutesLeft(deadline: number, now: number): number {
  return Math.max(1, Math.ceil((deadline - now) / 60_000));
}

const CLOUD_ROW = "mb-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1";

const PRESS_FAILURE = {
  arm: "Couldn't turn on Devin Cloud. The next thread will run locally.",
  disarm: "Couldn't turn off Devin Cloud. The next new Devin thread may still run in Cloud.",
};

/** The switch's place while nobody knows whether it is on: its outline, with no state and no
 *  press. No shimmer, as the row sits in the prompt stack. */
function UnknownCloudToggle({ failed, onRetry }: { failed: boolean; onRetry: () => void }) {
  return (
    <div aria-busy={!failed} className={CLOUD_ROW} data-devin-cloud-unknown="">
      <Toggle
        aria-hidden
        className={`${CLOUD_PILL} text-transparent disabled:opacity-100`}
        disabled
        size="sm"
        variant="outline"
      >
        <DevinIcon />
        Cloud
      </Toggle>
      {failed ? (
        <span
          className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
          role="alert"
        >
          <span className="truncate" title="Couldn't check whether Devin Cloud is on.">
            Couldn't check whether Devin Cloud is on.
          </span>
          <Button
            className="shrink-0 max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
            onClick={onRetry}
            size="xs"
            variant="link"
          >
            Retry
          </Button>
        </span>
      ) : null}
    </div>
  );
}

/** Do not read or arm a server-wide intent unless the server explicitly
 * reports that it lacks native Cloud support. Both native picks keep the
 * same control mounted while the composer reconciles its selection. */
function CloudToggle({ selected }: { selected: boolean }) {
  const status = useCloudStatus();
  if (selected || status.data?.supported) {
    return <DraftCloud logo={<DevinIcon />} selected={selected} status={status} />;
  }
  if (!status.data) {
    return (
      <UnknownCloudToggle
        failed={status.error !== null && !status.isFetching}
        onRetry={() => void status.refetch()}
      />
    );
  }
  return (
    <QueryClientProvider client={queryClient}>
      <LegacyCloudSwitch />
    </QueryClientProvider>
  );
}

/** On older hosts the first command of the next Devin thread on this server
 * claims the armed intent. Show its scope and expiry until then. */
function LegacyCloudSwitch() {
  const composer = useComposer();
  const queryClient = useQueryClient();
  const intent = useRpcQuery("cloudIntent", null, { staleTime: CLOUD_INTENT_STALE_MS });
  const setIntent = useRpcMutation("setCloudIntent");
  /** Null until a current read says whether Cloud is on. */
  const [pressed, setPressed] = useState<boolean | null>(null);
  /** Local-clock time the armed intent ends, from the server's relative expiry. */
  const [deadline, setDeadline] = useState<number | null>(null);
  const [failed, setFailed] = useState<"arm" | "disarm" | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** A read fetched before the latest press describes the state that press
   *  replaced, so only a newer read may overwrite the button. */
  const pressedAt = useRef(0);
  const pressSeq = useRef(0);
  useEffect(() => {
    // A cached answer that a press or a submit has outdated waits for the read replacing it.
    if (intent.isStale) return;
    if (intent.data !== undefined && intent.dataUpdatedAt > pressedAt.current) {
      setPressed(intent.data.armed);
      setDeadline(
        intent.data.expiresInMs === null ? null : intent.dataUpdatedAt + intent.data.expiresInMs,
      );
      setNow(intent.dataUpdatedAt);
    }
  }, [intent.data, intent.isStale, intent.dataUpdatedAt]);
  const submitting = composer.isSubmitting;
  useEffect(() => {
    if (submitting) markIntentStale(queryClient);
  }, [submitting, queryClient]);
  // Tick while armed so the minutes count down, and drop the armed look once it expires.
  const armedUntil = pressed ? deadline : null;
  useEffect(() => {
    if (armedUntil === null) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= armedUntil) {
        setPressed(false);
        setDeadline(null);
        markIntentStale(queryClient);
      }
    }, 15_000);
    return () => clearInterval(timer);
  }, [armedUntil, queryClient]);
  const toggle = () => {
    const next = !pressed;
    const seq = ++pressSeq.current;
    pressedAt.current = Date.now();
    setPressed(next);
    setFailed(null);
    markIntentStale(queryClient);
    setIntent.mutate(
      { armed: next },
      {
        onSuccess: (result) => {
          if (seq !== pressSeq.current) return;
          const current = Date.now();
          setNow(current);
          setDeadline(result.expiresInMs === null ? null : current + result.expiresInMs);
        },
        onError: () => {
          if (seq !== pressSeq.current) return;
          setPressed(!next);
          setFailed(next ? "arm" : "disarm");
        },
      },
    );
    composer.focus();
  };
  if (pressed === null) {
    // An outdated answer still in the cache keeps the error up while a retry runs.
    return (
      <UnknownCloudToggle
        failed={intent.isError && !intent.isFetching}
        onRetry={() => void intent.refetch()}
      />
    );
  }
  const armedLabel = `Next new Devin thread runs in Cloud${deadline === null ? "" : ` · ${minutesLeft(deadline, now)} min left`}`;
  return (
    <div className={CLOUD_ROW}>
      <TooltipProvider delayDuration={200}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Toggle
              className={CLOUD_PILL}
              disabled={submitting}
              onPressedChange={toggle}
              pressed={pressed}
              size="sm"
              variant="outline"
            >
              <DevinIcon />
              Cloud
            </Toggle>
          </TooltipTrigger>
          <TooltipContent>
            Run the next new Devin thread on this server in Devin Cloud
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      {failed !== null ? (
        <span
          className="min-w-0 truncate text-xs text-destructive"
          role="alert"
          title={PRESS_FAILURE[failed]}
        >
          {PRESS_FAILURE[failed]}
        </span>
      ) : pressed ? (
        <span
          className="min-w-0 truncate text-xs text-muted-foreground tabular-nums"
          data-devin-cloud-armed=""
          title={armedLabel}
        >
          {armedLabel}
        </span>
      ) : null}
      {/* Focus returns to the editor after a press, so announce the change. */}
      <output className="sr-only">
        {pressed ? "Devin Cloud on for the next new Devin thread" : ""}
      </output>
    </div>
  );
}

function CloudBanner({ threadId }: { threadId: string }) {
  const data = useCloudSession(threadId);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (copied === "idle") return;
    const timer = setTimeout(() => setCopied("idle"), 1_800);
    return () => clearTimeout(timer);
  }, [copied]);

  if (data === undefined) return null;
  if (data.state === "hidden" || data.state === "unclaimed") return null;
  const active = data.state === "active" ? data : null;

  const copy = async () => {
    if (active === null) return;
    // bb's own writer: the native clipboard in bb Desktop, no focus or secure
    // origin needed. It resolves false instead of rejecting.
    const written = await experimental_copyToClipboard({ text: active.attachCommand });
    setCopied(written ? "copied" : "failed");
  };

  return (
    <div className="flex min-h-8 flex-col justify-center gap-2 px-3 py-1.5 text-xs text-foreground">
      <div className="flex min-h-6 items-center justify-between gap-3 max-md:min-h-11 pointer-coarse:min-h-11">
        <div className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <DevinIcon className="devin-cloud-logo text-foreground" />
          <span className="shrink-0 font-medium text-foreground">Devin Cloud</span>
          {active === null ? (
            <span className="truncate">Starting a cloud session…</span>
          ) : (
            <Button
              asChild
              className="min-w-0 shrink max-md:min-h-11 pointer-coarse:min-h-11"
              size="xs"
              variant="link"
            >
              <a href={active.url} rel="noreferrer" target="_blank" title={active.url}>
                <span className="truncate">Open in Devin</span>
              </a>
            </Button>
          )}
        </div>
        <Badge
          aria-live="polite"
          className="min-w-24 justify-center gap-1 uppercase"
          data-state={data.state}
          variant={active === null ? "secondary" : "info"}
        >
          <StatusDot tone="current" size="sm" />
          {active === null ? "Starting" : "Active"}
        </Badge>
      </div>

      <InputGroup className="max-md:h-auto pointer-coarse:h-auto max-md:min-h-11 pointer-coarse:min-h-11">
        <InputGroupInput
          aria-label="Devin attach command"
          className="min-w-0 font-mono text-xs"
          placeholder="Waiting for the Devin session ID…"
          readOnly
          title={active?.attachCommand}
          value={active?.attachCommand ?? ""}
        />
        <InputGroupAddon align="inline-end" className="max-md:py-0 pointer-coarse:py-0">
          <InputGroupButton
            type="button"
            aria-label="Copy Devin attach command"
            className="w-20"
            disabled={active === null}
            onClick={() => void copy()}
          >
            {copied === "copied" ? "Copied" : copied === "failed" ? "Copy failed" : "Copy"}
          </InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
  );
}

function CloudToggleBanner() {
  const composer = useComposer();
  const provider = composer.selection?.providerId;
  if (provider !== DEVIN_PROVIDER_ID && provider !== CLOUD_PROVIDER_ID) return null;
  return <CloudToggle key={composer.key} selected={provider === CLOUD_PROVIDER_ID} />;
}

function CloudSessionBanner() {
  const { scope } = useComposer();
  const threadId = scope.kind === "thread" ? scope.threadId : "";
  // A handoff can change the picker without changing the thread's provider.
  // Use bb's thread snapshot when available, otherwise let the RPC decide.
  const { thread, status } = useThread(threadId);
  if (!threadId || status === "loading") return null;
  if (thread?.providerId === CLOUD_PROVIDER_ID) {
    return <SyncedBanner key={threadId} threadId={threadId} logo={<DevinIcon />} />;
  }
  if (thread !== null && thread.providerId !== DEVIN_PROVIDER_ID) return null;
  return (
    <QueryClientProvider client={queryClient}>
      <CloudBanner threadId={threadId} />
    </QueryClientProvider>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "archive-notices", component: ArchiveNotices });
  app.slots.experimental_providerIcon({
    providerKind: "agent",
    providerId: "acp-devin",
    icon: DevinIcon,
  });
  app.slots.experimental_providerIcon(cloudIcon);
  app.slots.experimental_threadRowMetadata?.({ id: "cloud", component: CloudRowMark });
  // Cloud is chosen at thread creation, so the toggle lives on the new-thread
  // composer only; the banner covers the thread after that.
  app.composer.customize({
    id: "cloud-toggle",
    scopes: ["new-thread"],
    banners: [
      {
        id: "cloud-toggle",
        chrome: "bare",
        component: CloudToggleBanner,
      },
    ],
  });
  app.composer.customize({
    id: "cloud-session",
    scopes: ["thread"],
    banners: [
      {
        id: "cloud-session",
        chrome: "card",
        component: CloudSessionBanner,
      },
    ],
  });
});
