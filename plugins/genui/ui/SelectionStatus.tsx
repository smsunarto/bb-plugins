import { useEffect, useRef, type ReactNode } from "react";
import { QueryClient, useMutation, useQuery } from "@tanstack/react-query";
import { useRealtimeConnectionState, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import type { ModelState } from "../core/modelState";
import type { rpcContract } from "../server";

const cache = new QueryClient();
let revision = 0;
let client: string | undefined;

interface SelectionProps {
  values: ModelState;
  threadId: string;
  block: string;
  edited: boolean;
}

/** Only opted-in blocks mount this. All visible blocks in one thread share the read. */
export function SelectionStatus(props: SelectionProps) {
  const { values, isLoading } = useSettings();
  if (values?.shareSelections === false) return null;
  return isLoading ? <Row>{LOADING}</Row> : <SharedSelection {...props} />;
}

const LOADING = (
  <Skeleton
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Skeleton is a div.
    role="status"
    aria-label="Loading the shared selection"
    className="h-3 w-48 max-w-full motion-reduce:animate-none"
  />
);

function Row({ children }: { children: ReactNode }) {
  return (
    <div className="mt-1 flex min-h-6 min-w-0 items-center gap-2 max-md:min-h-11 pointer-coarse:min-h-11">
      {children}
    </div>
  );
}

function useSelectionSync({ values, threadId, block, edited }: SelectionProps) {
  const rpc = useRpc<typeof rpcContract>();
  const connected = useRealtimeConnectionState() === "connected";
  const queryKey = ["genui-selections", threadId];
  const selections = useQuery(
    {
      queryKey,
      queryFn: () => rpc.call("read_selections", { threadId }),
      enabled: connected,
      retry: false,
      gcTime: 0,
    },
    cache,
  );

  const { mutate, isPending, isError, variables } = useMutation(
    {
      retry: false,
      mutationFn: async (next: ModelState) => {
        client ??= crypto.getRandomValues(new Uint32Array(4)).join("-");
        const accepted = await rpc.call("share_selection", {
          threadId,
          block,
          client,
          revision: ++revision,
          values: next,
        });
        if (!accepted) throw new Error("Selection superseded or sharing disabled");
      },
      // Show what ui_state can actually read, including clears and evictions.
      onSuccess: () => cache.invalidateQueries({ queryKey }),
    },
    cache,
  );

  // Mounting, restoring local state and edits to unrelated controls must not
  // publish anything. Coalesce drags, and send only the latest offline edit.
  const key = JSON.stringify(values);
  const previous = useRef(key);
  const scheduled = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!edited) previous.current = key;
    if (previous.current === key || !connected) return;
    scheduled.current = window.setTimeout(() => {
      previous.current = key;
      mutate(values);
    }, 120);
    return () => window.clearTimeout(scheduled.current);
  }, [values, edited, connected, key, mutate]);

  const shared = selections.data?.find((entry) => entry.block === block);
  const refetching = selections.isError && selections.isFetching;
  const retry = isError || (selections.isError && !refetching);
  // Connecting, or the first list is on its way: nothing is known of what is shared.
  const loading = selections.data === undefined && !retry;
  const act = () => {
    if (isError && variables) mutate(variables);
    else if (selections.isError) void selections.refetch();
    else {
      // Clear wins even during the debounce window of a newer edit.
      window.clearTimeout(scheduled.current);
      previous.current = key;
      mutate({});
    }
  };
  return { shared, retry, act, connected, isPending, refetching, loading };
}

function selectionLabel({
  connected,
  retry,
  isPending,
  shared,
}: ReturnType<typeof useSelectionSync>) {
  if (!connected) return "Selection offline";
  if (retry) return "Couldn't sync selection";
  if (isPending) return "Syncing selection…";
  if (!shared) return "Agent can read filter changes";
  const detail = Object.entries(shared.values)
    .map(([name, value]) => `${name} = ${String(value)}`)
    .join(", ");
  return `Shared with agent · ${detail}`;
}

function SharedSelection(props: SelectionProps) {
  const sync = useSelectionSync(props);
  const { shared, retry, act, connected, isPending, refetching, loading } = sync;
  if (loading && !isPending) return <Row>{LOADING}</Row>;
  const action = retry ? "Retry" : shared ? "Clear" : null;
  const label = selectionLabel(sync);

  return (
    <Row>
      <output className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={label}>
        {label}
      </output>
      {action && connected ? (
        <Button
          variant="ghost"
          size="xs"
          className="max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11"
          disabled={isPending || refetching}
          aria-label={retry ? "Retry selection sync" : "Clear shared selection"}
          onClick={act}
        >
          {action}
        </Button>
      ) : null}
    </Row>
  );
}
