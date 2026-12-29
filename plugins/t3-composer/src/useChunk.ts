import { useCallback, useEffect, useState } from "react";

/**
 * Code kept out of the startup bundle, loaded once `isNeeded`. `chunk` is null until it is there,
 * and after a failure, where `retry` loads it again. `load` must keep its identity.
 */
export function useChunk<Chunk extends object>(load: () => Promise<Chunk>, isNeeded: boolean) {
  const [chunk, setChunk] = useState<Chunk | null>(null);
  const [isFailed, setIsFailed] = useState(false);
  const isMissing = isNeeded && !chunk && !isFailed;
  useEffect(() => {
    if (!isMissing) return;
    load().then(setChunk, () => setIsFailed(true));
  }, [isMissing, load]);
  return { chunk, isFailed, retry: useCallback(() => setIsFailed(false), []) };
}
