import { useMemo } from "react";
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { gtdSidebarRpcContract, HARNESS_PROVIDER_ID } from "../lib/rpc-contract";
// workaround:gtd-sidebar/keyed-read-dropped begin
import { useDroppedKeys } from "./use-dropped-keys";
// workaround:gtd-sidebar/keyed-read-dropped end

export const runsOnHarness = (thread: Pick<PluginSidebarThread, "providerId">) =>
  thread.providerId === HARNESS_PROVIDER_ID;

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
  // workaround:gtd-sidebar/keyed-read-dropped begin
  useDroppedKeys(keys, query);
  // workaround:gtd-sidebar/keyed-read-dropped end
  const { data, error } = query;
  return (thread) => {
    if (!runsOnHarness(thread)) return null;
    const listed = listedModel(thread);
    if (listed !== undefined) return listed;
    const model = data?.[thread.id];
    return model === undefined && error !== null ? null : model;
  };
}
