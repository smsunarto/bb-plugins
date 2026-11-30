import { useCallback, useEffect, useRef } from "react";
import { experimental_useRpcRefresh as useRpcRefresh } from "@get-bb/plugin-sdk/app";
import { onResume } from "@bb-plugins/ui/lib/native-shell";
import { useCommittedEvent } from "./use-committed-event";

/** Grace window for `rpcRefresh.isRefreshing` to flip true after `refresh()`. */
const RPC_REFRESH_START_GRACE_MS = 60;
/**
 * Upper bound on one whole refresh, so a read that never settles cannot leave
 * the pull spinner open. TanStack pauses a refetch while offline, which keeps
 * its promise pending until the network returns.
 */
export const SIDEBAR_REFRESH_MAX_WAIT_MS = 10_000;

/**
 * One deduplicated refresh path for pull-to-refresh and app resume. The
 * returned promise settles once every part has landed, or after
 * `SIDEBAR_REFRESH_MAX_WAIT_MS`, whichever is first; it never rejects.
 * - gtd-sidebar's own RPC queries (`listLifecycle`, `listCollapsedThreads`)
 *   refresh once through the SDK.
 * - `refetchCaptain()` refreshes Captain's separate plugin scope.
 * - `refreshWorkers()` refreshes hidden Review/Arena worker counts.
 *
 * Also runs on every native shell `resume` event while mounted.
 *
 * bb's `experimental_useSidebarThreads` has no client refetch API; its core
 * thread roster refreshes over bb's own realtime connection.
 */
export function useSidebarRefresh(
  refetchCaptain: () => Promise<void>,
  refreshWorkers: () => void,
): () => Promise<void> {
  const refreshRpc = useRpcRefreshAndWait();
  const refresh = useCommittedEvent(async () => {
    const rpcDone = refreshRpc();
    refreshWorkers();
    const captainDone = refetchCaptain().catch(() => undefined);
    // Neither part rejects, and this is the whole refresh's only deadline.
    await settleWithin(Promise.all([rpcDone, captainDone]), SIDEBAR_REFRESH_MAX_WAIT_MS);
  });
  useEffect(() => onResume(() => void refresh()), [refresh]);
  return refresh;
}

// workaround:gtd-sidebar/rpc-refresh-promise
// workaround:gtd-sidebar/rpc-refresh-promise begin
/**
 * Refreshes this plugin's RPC queries and resolves when they have landed.
 *
 * SDK `experimental_useRpcRefresh().refresh()` drops the `invalidateTags`
 * promise, so completion is inferred from `isRefreshing`: it must turn true
 * within the start grace and then back to false. The caller caps the wait; a
 * waiter still pending ends when `isRefreshing` next falls, or on unmount.
 */
function useRpcRefreshAndWait(): () => Promise<void> {
  const rpcRefresh = useRpcRefresh();
  const isRefreshingRef = useRef(rpcRefresh.isRefreshing);
  const waitersRef = useRef<Set<{ sawActive: boolean; finish: () => void }>>(new Set());

  useEffect(() => {
    isRefreshingRef.current = rpcRefresh.isRefreshing;
    for (const waiter of waitersRef.current) {
      if (rpcRefresh.isRefreshing) {
        waiter.sawActive = true;
      } else if (waiter.sawActive) {
        waiter.finish();
      }
    }
  }, [rpcRefresh.isRefreshing]);

  useEffect(
    () => () => {
      for (const waiter of waitersRef.current) waiter.finish();
    },
    [],
  );

  const { refresh } = rpcRefresh;
  return useCallback(() => {
    const done = new Promise<void>((resolve) => {
      const waiter = {
        sawActive: isRefreshingRef.current,
        finish: () => {
          clearTimeout(graceTimer);
          waitersRef.current.delete(waiter);
          resolve();
        },
      };
      const graceTimer = setTimeout(() => {
        if (!waiter.sawActive && !isRefreshingRef.current) waiter.finish();
      }, RPC_REFRESH_START_GRACE_MS);
      waitersRef.current.add(waiter);
    });
    refresh();
    return done;
  }, [refresh]);
}
// workaround:gtd-sidebar/rpc-refresh-promise end

/** Resolves when `work` settles or `ms` passes, whichever is first. */
async function settleWithin(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
