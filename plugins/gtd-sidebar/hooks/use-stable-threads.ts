import { useLayoutEffect, useMemo, useState } from "react";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import { retainUnchangedThreads } from "../lib/stable-threads";

type Threads = readonly PluginSidebarThread[];

// Only committed renders advance the cache. An interrupted update must not
// evict the identities of rows still on screen.
function createThreadCache(initial: Threads) {
  let committed = initial;
  return {
    select: (threads: Threads) => retainUnchangedThreads(committed, threads),
    commit(threads: Threads) {
      committed = threads;
    },
  };
}

/** Reuse unchanged rows without scheduling a second render of the inbox. */
export function useStableThreads(threads: Threads): Threads {
  const [cache] = useState(() => createThreadCache(threads));
  const retained = useMemo(() => cache.select(threads), [cache, threads]);
  useLayoutEffect(() => cache.commit(retained), [cache, retained]);
  return retained;
}
