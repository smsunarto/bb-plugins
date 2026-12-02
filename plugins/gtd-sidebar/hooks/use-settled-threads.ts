import { useEffect } from "react";
import type { PluginSidebarThreadsState } from "@get-bb/plugin-sdk/app";
import { needsOlderArchivePage } from "../lib/settled-threads";

/**
 * Keeps the host's archive paged far enough back to cover the Settled window.
 *
 * bb pages its archive newest first, so the effect asks for one more page
 * whenever every archive it has seen is still on the shelf. The page arrives
 * through the same `experimental_useSidebarThreads` list, which re-runs this
 * until an archive older than the window turns up.
 */
export function useSettledArchivePaging(
  sidebar: Pick<PluginSidebarThreadsState, "experimental_archived" | "threads">,
  now: number,
): void {
  const archived = sidebar.experimental_archived;
  const needsPage = needsOlderArchivePage(sidebar.threads, archived, now);
  useEffect(() => {
    if (!needsPage || archived === null) return;
    void archived.fetchNextPage().catch(() => undefined);
  }, [archived, needsPage]);
}
