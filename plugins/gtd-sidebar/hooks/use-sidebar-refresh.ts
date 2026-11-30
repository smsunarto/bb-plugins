import { useEffect } from "react";
import { experimental_useRpcRefresh as useRpcRefresh } from "@get-bb/plugin-sdk/app";
import { onResume } from "@bb-plugins/ui/lib/native-shell";
import { useCommittedEvent } from "./use-committed-event";

/**
 * Refreshes the sidebar's own data on every native shell `resume` event while
 * mounted:
 * - gtd-sidebar's own RPC queries (`listLifecycle`, `listCollapsedThreads`)
 *   refresh once through the SDK.
 * - `refetchCaptain()` refreshes Captain's separate plugin scope.
 * - `refreshWorkers()` refreshes hidden Review/Arena worker counts.
 *
 * bb's `experimental_useSidebarThreads` has no client refetch API; its core
 * thread roster refreshes over bb's own realtime connection.
 */
export function useSidebarRefresh(
  refetchCaptain: () => Promise<void>,
  refreshWorkers: () => void,
): void {
  const { refresh: refreshRpc } = useRpcRefresh();
  const refresh = useCommittedEvent(() => {
    refreshRpc();
    refreshWorkers();
    void refetchCaptain().catch(() => undefined);
  });
  useEffect(() => onResume(() => refresh()), [refresh]);
}
