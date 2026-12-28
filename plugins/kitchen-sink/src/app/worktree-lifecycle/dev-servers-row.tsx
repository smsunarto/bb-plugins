import {
  experimental_DetailRow as DetailRow,
  experimental_ThreadContextCardRow as CardRow,
  experimental_useEnvironment as useEnvironment,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  type ExperimentalThreadInfoProps,
} from "@get-bb/plugin-sdk/app";
import { QueryClientProvider, useMutationState } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@bb-plugins/ui/button";
import { Spinner } from "@bb-plugins/ui/spinner";
import { StatusDot } from "@bb-plugins/ui/status-dot";
import type { DevServer } from "../../shared/worktree-lifecycle.ts";
import { queryClient } from "../query.ts";
import { queryKey, useRpcMutation, useRpcQuery } from "../rpc.ts";
import { RowActionButton } from "../thread-details/rows.tsx";

const POLL_INTERVAL_MS = 5_000;

function visiblePollInterval(): number | false {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
  return POLL_INTERVAL_MS;
}

function useThreadDevServers(threadId: string, environmentId: string | null) {
  const input = environmentId ? { threadId, environmentId } : { threadId };
  const query = useRpcQuery("threadDevServers", input, {
    enabled: environmentId !== null,
    staleTime: 3_000,
    retry: false,
    refetchInterval: visiblePollInterval,
    refetchIntervalInBackground: false,
  });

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
  environmentId: string;
}) {
  const navigate = useBbNavigate();
  const { servers, stoppingPorts, stop } = useThreadDevServers(threadId, environmentId);
  if (servers.length === 0) return null;

  return (
    <>
      {servers.map((server) => {
        const stopping = stoppingPorts.includes(server.port);
        return (
          <CardRow
            key={server.port}
            leading={<StatusDot tone="success" size="sm" />}
            label={<span className="truncate font-mono">{`localhost:${server.port}`}</span>}
            trailing={
              stopping ? (
                <>
                  <span className="sr-only">Stopping</span>
                  <Spinner className="-mr-0.5 size-4" />
                </>
              ) : (
                <span className="truncate font-mono text-[11px] text-muted-foreground">
                  {server.command}
                </span>
              )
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
  const sidebar = useSidebarThreads();
  const thread = sidebar.threads.find((candidate) => candidate.id === threadId) ?? null;
  if (!thread) return null;
  const ownEnvId = thread.environment?.id ?? null;
  if (ownEnvId) {
    return <DevServersInfoRowBody threadId={threadId} environmentId={ownEnvId} />;
  }
  const firstLinkedId = thread.experimental_workEnvironmentIds[0] ?? null;
  if (!firstLinkedId) return null;
  return <LinkedDevServersInfoRow threadId={threadId} environmentId={firstLinkedId} />;
}

function LinkedDevServersInfoRow({
  threadId,
  environmentId,
}: {
  threadId: string;
  environmentId: string;
}) {
  const linked = useEnvironment(environmentId);
  if (linked.environment?.unavailableLabel !== null) return null;
  return <DevServersInfoRowBody threadId={threadId} environmentId={environmentId} />;
}

function DevServersInfoRowBody({
  threadId,
  environmentId,
}: {
  threadId: string;
  environmentId: string;
}) {
  const navigate = useBbNavigate();
  const { servers, stoppingPorts, stop } = useThreadDevServers(threadId, environmentId);
  if (servers.length === 0) return null;

  return (
    <DetailRow icon="Globe" label="Servers" align="start">
      <div className="flex min-w-0 flex-col gap-1">
        {servers.map((server) => (
          <div key={server.port} className="flex min-w-0 items-center justify-between gap-2">
            <Button
              type="button"
              variant="plain"
              size="sm"
              aria-label={`Open ${server.url} (${server.command})`}
              className="h-auto min-w-0 flex-1 justify-start gap-1.5 px-0 py-0 text-left text-[length:inherit] font-normal text-foreground max-md:pointer-coarse:min-h-11"
              onClick={() => openServerUrl(navigate, server.url)}
            >
              <StatusDot tone="success" size="sm" />
              <span
                className="truncate font-mono"
                title={`${server.url} (${server.command}, PID ${server.pid})`}
              >{`localhost:${server.port}`}</span>
              <span className="truncate text-xs text-muted-foreground">{server.command}</span>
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
