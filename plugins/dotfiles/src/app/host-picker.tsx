import { useEffect, type ReactElement } from "react";
import { toast } from "sonner";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@bb-plugins/ui/select";
import { queryClient } from "./query.ts";
import { queryKey, useRpcMutation, useRpcQuery, type RPCOutput } from "./rpc.ts";
import { errorMessage } from "./tasks.ts";

/**
 * The overview of the panel's machine: the stored pick, else the bb server's
 * own. Every read and write names the machine this returns, so a cached file
 * or a draft never crosses to another machine's checkout.
 */
export function usePanelOverview() {
  const hosts = useRpcQuery("hosts");
  // A failed host list leaves the pick to the server rather than stalling.
  const hostId = hosts.data?.selectedHostId ?? undefined;
  return useRpcQuery("overview", { hostId }, { enabled: !hosts.isPending });
}

type Overview = RPCOutput<"overview">;
export type ReadyOverview = Extract<Overview, { state: "ready" }>;

/** Why the shown overview may be out of date. */
export interface OverviewStaleness {
  /** `offline`: the machine dropped after a good read. `error`: a refresh failed. */
  readonly reason: "offline" | "error";
  readonly message: string;
}

/**
 * The overview to render, kept usable through a failed refresh or a machine
 * dropping offline. `data` is the latest result, or the machine's last ready
 * one while `stale` says why it may be old; `error` is set only when there is
 * nothing to show at all. An open editor therefore stays mounted, with its
 * draft, while the connection recovers.
 */
export interface PanelOverview {
  readonly data: Overview | undefined;
  readonly isPending: boolean;
  readonly stale: OverviewStaleness | null;
  readonly error: Error | null;
  readonly retry: () => void;
}

/** Where the last ready overview of each machine lives; `queryClient.clear()` drops it too. */
function lastReadyKey(hostId: string) {
  return ["overview:last-ready", hostId] as const;
}

export function usePanelView(): PanelOverview {
  const overview = usePanelOverview();
  const data = overview.data;
  useEffect(() => {
    if (data?.state === "ready") queryClient.setQueryData(lastReadyKey(data.host.id), data);
  }, [data]);
  const retry = () => void overview.refetch();
  if (data === undefined) {
    return {
      data: undefined,
      isPending: overview.isPending,
      stale: null,
      error: overview.isError ? overview.error : null,
      retry,
    };
  }
  if (data.state === "offline") {
    const lastReady = queryClient.getQueryData<ReadyOverview>(lastReadyKey(data.host.id));
    if (lastReady !== undefined) {
      return {
        data: lastReady,
        isPending: false,
        stale: { reason: "offline", message: `${data.host.name} is not connected.` },
        error: null,
        retry,
      };
    }
  }
  return {
    data,
    isPending: false,
    stale: overview.isError
      ? { reason: "error", message: `Couldn't refresh: ${errorMessage(overview.error)}` }
      : null,
    error: null,
    retry,
  };
}

export function HostPicker(): ReactElement {
  const hosts = useRpcQuery("hosts");
  const select = useRpcMutation("selectHost", {
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKey("hosts") }),
    onError: (error) => toast.error(`Switching machine failed: ${errorMessage(error)}`),
  });
  if (hosts.data === undefined && hosts.isError) {
    return (
      <Button
        size="xs"
        variant="outline"
        className="shrink-0 max-md:h-11"
        onClick={() => void hosts.refetch()}
      >
        <span title="Couldn't load machines">Retry machines</span>
      </Button>
    );
  }
  if (hosts.data === undefined) {
    // Holds the trigger's place so the repo path beside it does not jump when hosts load.
    return <Skeleton aria-hidden="true" className="h-6 w-24 shrink-0 max-md:h-11" />;
  }
  const { selectedHostId } = hosts.data;
  return (
    <Select
      value={selectedHostId ?? undefined}
      disabled={select.isPending}
      onValueChange={(hostId) => select.mutate({ hostId })}
    >
      <SelectTrigger
        aria-label="Machine"
        className="h-6 w-auto max-w-40 shrink-0 gap-1 px-1 py-0 text-xs max-md:h-11 max-md:pointer-coarse:px-2"
      >
        <SelectValue placeholder="Choose a machine" />
      </SelectTrigger>
      <SelectContent>
        <SelectGroup>
          {hosts.data.hosts.map((host) => (
            <SelectItem key={host.id} value={host.id}>
              {host.connected ? host.name : `${host.name} · offline`}
            </SelectItem>
          ))}
        </SelectGroup>
      </SelectContent>
    </Select>
  );
}
