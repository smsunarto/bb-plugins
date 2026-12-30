import {
  experimental_DetailRow as DetailRow,
  experimental_ThreadContextCardRow as CardRow,
  useBbNavigate,
  type ExperimentalThreadInfoProps,
} from "@get-bb/plugin-sdk/app";
import { QueryClientProvider, replaceEqualDeep, useMutationState } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@bb-plugins/ui/button";
import { Spinner } from "@bb-plugins/ui/spinner";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import type { DevServer, ThreadDevServersOutput } from "../../shared/worktree-lifecycle.ts";
import { recallCount, rememberCount } from "../lib/thread-memory.ts";
import { queryClient } from "../query.ts";
import { queryKey, useRpcMutation, useRpcQuery } from "../rpc.ts";
import { LoadingLabel, LoadingValue, RowActionButton } from "../thread-details/rows.tsx";
import { useWorkplace } from "../thread-details/workplace.tsx";

const POLL_INTERVAL_MS = 5_000;

function visiblePollInterval(): number | false {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
  return POLL_INTERVAL_MS;
}

/** An unreachable machine says nothing about its servers, so the last ones known stay. */
function keepKnownServers(known: unknown, next: unknown): unknown {
  return known && (next as ThreadDevServersOutput).hostOffline
    ? known
    : replaceEqualDeep(known, next);
}

function useThreadDevServers(threadId: string, environmentId: string | null) {
  const input = environmentId ? { threadId, environmentId } : { threadId };
  const query = useRpcQuery("threadDevServers", input, {
    enabled: environmentId !== null,
    staleTime: 3_000,
    retry: false,
    refetchInterval: visiblePollInterval,
    refetchIntervalInBackground: false,
    structuralSharing: keepKnownServers,
  });

  const [remembered] = useState(() => recallCount("dev-servers", threadId));
  const answered = query.data && !query.data.hostOffline ? query.data.servers.length : null;
  useEffect(() => {
    if (answered !== null) rememberCount("dev-servers", threadId, answered);
  }, [threadId, answered]);

  // Read from the shared client, so the card and the Info tab agree and a reopened card remembers.
  const mutationKey = ["stopDevServer", threadId];
  const stoppingPorts = useMutationState({
    filters: { mutationKey, status: "pending" },
    select: ({ state }) => (state.variables as { port: number }).port,
  });
  const stopMutation = useRpcMutation("stopDevServer", {
    mutationKey,
    onSuccess: (result) => {
      if (result.stopped) {
        toast.success(`Stopped server on port ${result.port}`);
      } else {
        toast.info(`No server running on port ${result.port}`);
      }
      // Returned so the button stays busy until the refreshed list drops the stopped server.
      return queryClient.invalidateQueries({ queryKey: queryKey("threadDevServers", input) });
    },
    onError: (error, variables) => {
      toast.error(`Could not stop server on port ${variables.port}`, {
        description: error.message,
      });
    },
  });

  const stop = (server: DevServer) => {
    if (stoppingPorts.includes(server.port)) return;
    stopMutation.mutate({
      threadId,
      port: server.port,
      pid: server.pid,
      ...(environmentId ? { environmentId } : {}),
    });
  };

  return {
    servers: query.data?.servers ?? [],
    /** Places to hold until the first check answers: as many servers as the thread last had. */
    held: query.isPending ? Array.from({ length: remembered }, (_, index) => index) : [],
    stoppingPorts,
    stop,
  };
}

function openServerUrl(navigate: ReturnType<typeof useBbNavigate>, url: string): void {
  const opened = navigate.openUrl(url);
  if (!opened) {
    toast.error("Could not open server URL", { description: url });
  }
}

/**
 * A stop square in a ring. bb's icon set has only `Square`, which reads as an empty checkbox
 * outlined and as a color swatch filled, since this button has no edge of its own at rest.
 */
function StopGlyph() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden className="size-4">
      <circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" />
      <rect x="5" y="5" width="6" height="6" rx="1" fill="currentColor" />
    </svg>
  );
}

/** Stops one server, in the context card and the Info tab alike. Only the Info tab passes `stopping`. */
function StopServerButton({
  port,
  stopping = false,
  onStop,
}: {
  port: number;
  stopping?: boolean;
  onStop: () => void;
}) {
  return (
    <RowActionButton
      icon={<StopGlyph />}
      label={`Stop server on port ${port}`}
      busy={stopping}
      onClick={onStop}
    />
  );
}

/**
 * Compact live dev server rows inside the thread context card (`experimental_threadContextCardRow`).
 * Mounted only while the card is visible, so probing does zero work when closed.
 */
export function DevServersCardRows({
  threadId,
  environmentId,
}: {
  threadId: string;
  /** Null while the checkout is not known yet. */
  environmentId: string | null;
}) {
  const navigate = useBbNavigate();
  const { servers, held, stoppingPorts, stop } = useThreadDevServers(threadId, environmentId);

  return (
    <>
      {held.map((index) => (
        <CardRow
          key={`held-${index}`}
          leading={<StatusDot tone="muted" size="sm" />}
          label={<LoadingLabel>Checking for dev servers…</LoadingLabel>}
        />
      ))}
      {servers.map((server) => {
        const stopping = stoppingPorts.includes(server.port);
        return (
          <CardRow
            key={server.port}
            leading={<StatusDot tone="success" size="sm" />}
            // The command is part of the label because bb never shrinks `trailing`: a long one there
            // pushed the port out. It carries bb's mark for trailing text, so it still hides under
            // the Stop button on hover.
            label={
              <span className="flex items-center gap-2 font-mono">
                <span className="shrink-0">{`localhost:${server.port}`}</span>
                {stopping ? null : (
                  <span
                    data-thread-context-card-row-trailing=""
                    className="ml-auto min-w-0 truncate text-[11px] text-muted-foreground"
                  >
                    {server.command}
                  </span>
                )}
              </span>
            }
            trailing={
              stopping ? (
                <>
                  <span className="sr-only">Stopping</span>
                  <span className="-mr-0.5">
                    <Spinner className="size-4" />
                  </span>
                </>
              ) : undefined
            }
            title={`${server.url} (${server.command}, PID ${server.pid})`}
            // bb hides `action` until the row is hovered or focused, so a stopping row shows its
            // spinner in `trailing` instead. It opens nothing: the second click of a double-click
            // on Stop would land on the row.
            onClick={stopping ? undefined : () => openServerUrl(navigate, server.url)}
            action={
              stopping ? undefined : (
                <StopServerButton port={server.port} onStop={() => stop(server)} />
              )
            }
          />
        );
      })}
    </>
  );
}

/**
 * Thread Info panel row (`i` tab, mobile & desktop) listing live listening dev servers
 * for the thread's checkout with clickable URLs and 44x44px Stop buttons on mobile.
 */
export function DevServersInfoRow(props: ExperimentalThreadInfoProps) {
  return (
    <QueryClientProvider client={queryClient}>
      <DevServersInfoRowContent key={props.threadId} {...props} />
    </QueryClientProvider>
  );
}

function DevServersInfoRowContent({ threadId }: ExperimentalThreadInfoProps) {
  const { probes, checkout, loading } = useWorkplace(threadId);
  return (
    <>
      {probes}
      {checkout || loading ? (
        <DevServersInfoRowBody
          threadId={threadId}
          environmentId={checkout?.environmentId ?? null}
        />
      ) : null}
    </>
  );
}

function DevServersInfoRowBody({
  threadId,
  environmentId,
}: {
  threadId: string;
  /** Null while the checkout is not known yet. */
  environmentId: string | null;
}) {
  const navigate = useBbNavigate();
  const { servers, held, stoppingPorts, stop } = useThreadDevServers(threadId, environmentId);
  if (servers.length === 0 && held.length === 0) return null;

  return (
    <DetailRow icon="Globe" label="Servers" align="start">
      <div className="flex min-w-0 flex-col gap-1">
        {held.map((index) => (
          <LoadingValue key={`held-${index}`} className="h-4 w-32">
            Checking for dev servers…
          </LoadingValue>
        ))}
        {servers.map((server) => (
          <div
            key={server.port}
            // A phone's Stop button is 44px wide around a 16px glyph, so it brings its own gap.
            className="@container flex min-w-0 items-center justify-between gap-2 max-md:pointer-coarse:gap-0"
          >
            <Button
              type="button"
              variant="plain"
              size="sm"
              aria-label={`Open ${server.url} (${server.command})`}
              className="h-auto min-w-0 flex-1 justify-start gap-1.5 px-0 py-0 text-left text-[length:inherit] font-normal text-foreground max-md:pointer-coarse:min-h-11"
              onClick={() => openServerUrl(navigate, server.url)}
            >
              {/* The command gives way first, then the host. The port never does, and in the narrowest
                  rows it stands alone. */}
              <StatusDot tone="success" size="sm" className="@max-[7.5rem]:hidden" />
              <span
                className="flex min-w-0 flex-1 items-baseline"
                title={`${server.url} (${server.command}, PID ${server.pid})`}
              >
                <span className="min-w-0 truncate font-mono @max-[7.5rem]:hidden">localhost</span>
                <span className="shrink-0 font-mono">{`:${server.port}`}</span>
                {/* An indent, unlike a gap, takes no room once the command has none. */}
                <span className="min-w-0 flex-1 truncate indent-1.5 text-xs text-muted-foreground">
                  {server.command}
                </span>
              </span>
            </Button>
            <StopServerButton
              port={server.port}
              stopping={stoppingPorts.includes(server.port)}
              onStop={() => stop(server)}
            />
          </div>
        ))}
      </div>
    </DetailRow>
  );
}
