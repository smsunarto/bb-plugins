import { useEffect, useMemo } from "react";
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";

export const runsOnHarness = (thread: Pick<PluginSidebarThread, "providerId">) =>
  thread.providerId === "bb-harness";

/** A bb with get-bb/bb#10689 lists the model with the thread; null before its first turn. */
const listedModel = (thread: PluginSidebarThread) =>
  (thread as { experimental_model?: string | null }).experimental_model;

/**
 * The models of the bb harness threads among `threads`, the mounted rows. An
 * older bb's list leaves the model out, so the backend is asked, once for all
 * the rows that lack it; with none, nothing is asked.
 *
 * Returns a thread's model: null for none, or when it can't be read, and
 * undefined until the first answer.
 */
export function useHarnessModels(
  threads: readonly PluginSidebarThread[],
): (thread: PluginSidebarThread) => string | null | undefined {
  const joined = threads
    .filter((thread) => runsOnHarness(thread) && listedModel(thread) === undefined)
    .map((thread) => thread.id)
    .join(",");
  const keys = useMemo(() => (joined === "" ? [] : joined.split(",")), [joined]);
  const query = useRpcKeyedQuery({
    contract: gtdSidebarRpcContract,
    method: "threadModels",
    keys,
    enabled: keys.length > 0,
  });
  const { data, error } = query;
  // workaround:gtd-sidebar/keyed-read-dropped begin
  // The first row to ask while the hook's read of no keys settles is never read.
  const { isFetching, refetch } = query;
  const dropped = !isFetching && error === null && keys.some((id) => data?.[id] === undefined);
  useEffect(() => {
    if (!dropped) return;
    // A read that starts by itself ends the wait.
    const timer = setTimeout(() => void refetch(), 100);
    return () => clearTimeout(timer);
  }, [dropped, refetch]);
  // workaround:gtd-sidebar/keyed-read-dropped end
  return (thread) => {
    if (!runsOnHarness(thread)) return null;
    const model = listedModel(thread) ?? data?.[thread.id];
    if (model !== undefined) return model;
    return listedModel(thread) === null || error !== null ? null : undefined;
  };
}
