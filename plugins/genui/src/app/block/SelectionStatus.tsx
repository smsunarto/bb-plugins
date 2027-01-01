import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useRealtimeConnectionState, useSettings } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import type { ModelState } from "../../core/reply/modelState";
import { useRead, useWrite } from "../reads";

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
    className="h-3 w-48 max-w-full"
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
  const connected = useRealtimeConnectionState() === "connected";
  const selections = useRead("read_selections", { threadId }, connected);
  const { refetch } = selections;
  const send = useWrite("share_selection");
  /** An update on its way, and the values the last one failed to share. */
  const [{ isPending, unshared }, setUpdate] = useState<{
    readonly isPending: boolean;
    readonly unshared: ModelState | null;
  }>({ isPending: false, unshared: null });
  const latest = useRef(0);
  const share = useCallback(
    async (next: ModelState) => {
      client ??= crypto.getRandomValues(new Uint32Array(4)).join("-");
      const own = ++revision;
      latest.current = own;
      setUpdate({ isPending: true, unshared: null });
      // Not taken: a newer one came first, or sharing was turned off.
      const taken = await send({ threadId, block, client, revision: own, values: next }).catch(
        () => false,
      );
      // Show what ui_state can actually read, including clears and evictions.
      if (taken) await refetch();
      if (latest.current === own) setUpdate({ isPending: false, unshared: taken ? null : next });
    },
    [send, refetch, threadId, block],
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
      void share(values);
    }, 120);
    return () => window.clearTimeout(scheduled.current);
  }, [values, edited, connected, key, share]);

  const shared = selections.data?.find((entry) => entry.block === block);
  const unread = selections.error !== null;
  const refetching = unread && selections.isFetching;
  const retry = unshared !== null || (unread && !refetching);
  // Connecting, or the first list is on its way: nothing is known of what is shared.
  const loading = selections.data === undefined && !retry;
  const act = () => {
    if (unshared !== null) void share(unshared);
    else if (unread) void selections.refetch();
    else {
      // Clear wins even during the debounce window of a newer edit.
      window.clearTimeout(scheduled.current);
      previous.current = key;
      void share({});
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
