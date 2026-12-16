import { useEffect, type ReactNode } from "react";
import { QueryClient, useQueries } from "@tanstack/react-query";
import { useRpc, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import type { AppLibrary } from "../core/appLibraries";
import type { rpcContract } from "../server";

// One query per pinned library, shared across frames and virtualized remounts.
const cache = new QueryClient();

export function AppLibraries({
  names,
  onError,
  children,
}: {
  names: readonly AppLibrary[];
  onError: () => void;
  children: (scripts: readonly string[]) => ReactNode;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const connected = useRealtimeConnectionState() === "connected";
  const results = useQueries(
    {
      queries: names.map((name) => ({
        queryKey: ["genui-library", name],
        queryFn: () => rpc.call("app_library", { name }),
        enabled: connected,
        staleTime: Infinity,
        retry: false,
      })),
    },
    cache,
  );
  const failed = results.find((result) => result.isError);
  const unavailable = !connected && results.some((result) => result.data === undefined);
  const hasError = failed !== undefined || unavailable;
  useEffect(() => {
    if (hasError) onError();
  }, [hasError, onError]);
  if (unavailable)
    return (
      <p className="text-sm text-muted-foreground">Waiting for the server to load app libraries.</p>
    );
  if (failed) {
    return (
      <div className="flex min-w-0 items-center gap-2 py-2">
        <p role="alert" className="min-w-0 flex-1 text-sm text-muted-foreground">
          Couldn't load app libraries.
        </p>
        <Button
          variant="outline"
          size="sm"
          className="max-md:min-h-11 pointer-coarse:min-h-11"
          onClick={() => {
            for (const result of results) if (result.isError) void result.refetch();
          }}
        >
          Retry
        </Button>
      </div>
    );
  }
  const scripts = results.flatMap(({ data }) => (data === undefined ? [] : [data]));
  if (scripts.length < names.length)
    return <Skeleton className="h-40 w-full" aria-label="Loading app libraries" />;
  return children(scripts);
}
