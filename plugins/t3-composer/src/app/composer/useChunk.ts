import { useCallback, useEffect, useState } from "react";

const loaded = new Map<unknown, object>();

/** Loads code kept out of the startup bundle, and keeps it for every later `useChunk`. */
export async function keepChunk<Chunk extends object>(load: () => Promise<Chunk>): Promise<Chunk> {
  const chunk = await load();
  loaded.set(load, chunk);
  return chunk;
}

/**
 * Code kept out of the startup bundle, loaded once `isNeeded` and kept for every later mount.
 * `chunk` is null until it is there, and after a failure, where `retry` loads it again. `load`
 * must keep its identity.
 */
export function useChunk<Chunk extends object>(load: () => Promise<Chunk>, isNeeded: boolean) {
  const [, setArrived] = useState(0);
  const [hasFailed, setHasFailed] = useState(false);
  const chunk = (loaded.get(load) as Chunk | undefined) ?? null;
  const isFailed = !chunk && hasFailed;
  const isMissing = isNeeded && !chunk && !isFailed;
  useEffect(() => {
    if (!isMissing) return;
    let isLatest = true;
    keepChunk(load).then(
      () => setArrived((count) => count + 1),
      () => isLatest && setHasFailed(true),
    );
    return () => {
      isLatest = false;
    };
  }, [isMissing, load]);
  return { chunk, isFailed, retry: useCallback(() => setHasFailed(false), []) };
}
