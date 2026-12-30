// workaround:gtd-sidebar/keyed-read-dropped
import { useEffect } from "react";

/**
 * Reads the keys the SDK's keyed query left out: those that joined it while its
 * read of no keys was settling. `refetchKeys` keeps the rows it has.
 */
export function useDroppedKeys(
  keys: readonly string[],
  query: {
    data: Readonly<Record<string, unknown>> | undefined;
    error: unknown;
    isFetching: boolean;
    refetchKeys(keys: readonly string[]): Promise<void>;
  },
): void {
  const { data, error, isFetching, refetchKeys } = query;
  const dropped =
    isFetching || error !== null ? "" : keys.filter((key) => data?.[key] === undefined).join(",");
  useEffect(() => {
    if (dropped === "") return;
    // A read that starts by itself ends the wait.
    const timer = setTimeout(() => void refetchKeys(dropped.split(",")), 100);
    return () => clearTimeout(timer);
  }, [dropped, refetchKeys]);
}
