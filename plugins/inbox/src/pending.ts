import { queryOptions, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import { limit } from "./queue";
import type { Item } from "./server";

type Pending = { time: number; body: string };
type Thread = {
  id: string;
  latestAttentionAt: number;
  providerId: string;
  displayTitle: string;
  environment?: { name: string | null } | null;
};
const load = limit(6);

// Only new queries need initial data. Index prior revisions once per batch.
export function priorPending(client: QueryClient) {
  let index: Map<string, Pending | null> | undefined;
  return (id: string) => {
    if (!index) {
      index = new Map();
      for (const [key, value] of client.getQueriesData<Pending | null>({ queryKey: ["Agents"] })) {
        if (typeof key[1] === "string" && value !== undefined) index.set(key[1], value);
      }
    }
    return index.get(id);
  };
}

export function pendingQuery(
  prior: ReturnType<typeof priorPending>,
  thread: Thread,
  fetch: (id: string, revision: number) => Promise<Pending | null>,
  poll: boolean,
) {
  const { id, latestAttentionAt: revision } = thread;
  return queryOptions<Pending | null, Error, Item | null, readonly ["Agents", string, number]>({
    queryKey: ["Agents", id, revision] as const,
    queryFn: ({ signal }) => load(() => fetch(id, revision), signal),
    refetchInterval: poll ? 60000 : false,
    // A changed attention timestamp can precede the interaction response. Keep
    // this thread's prior row until the server confirms its new revision.
    initialDataUpdatedAt: 0,
    initialData: () => prior(id),
    select: (last): Item | null =>
      last && {
        ...last,
        id: id + ":" + last.time,
        target: id,
        sender: thread.providerId,
        place: thread.environment?.name ?? "bb",
        title: thread.displayTitle || "Untitled thread",
      },
  });
}

export function combinePending(results: UseQueryResult<Item | null>[]) {
  return {
    data: results.flatMap((r) => (r.data ? [r.data] : [])),
    isError: results.some((r) => r.isError),
    isPending: results.length > 0 && results.every((r) => r.isPending),
    isSuccess: results.every((r) => r.isSuccess),
    refetch: () => Promise.all(results.filter((r) => r.isError).map((r) => r.refetch())),
  };
}
