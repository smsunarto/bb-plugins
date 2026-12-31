import { useEffect, type ReactNode } from "react";
import { useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import type { AppLibrary } from "../../core/app-block/appLibraries";
import { useFixedRead } from "../reads";

/** A library's pinned script, read once for every app that uses it. */
function useLibrary(name: AppLibrary, names: readonly AppLibrary[]) {
  const connected = useRealtimeConnectionState() === "connected";
  return useFixedRead("app_library", { name }, { enabled: connected && names.includes(name) });
}

export function AppLibraries({
  names,
  height,
  onError,
  children,
}: {
  names: readonly AppLibrary[];
  /** The height the app opens at, held while they load. */
  height: number;
  onError: () => void;
  children: (scripts: readonly string[]) => ReactNode;
}) {
  const libraries: Readonly<Record<AppLibrary, ReturnType<typeof useLibrary>>> = {
    chart: useLibrary("chart", names),
    konva: useLibrary("konva", names),
    three: useLibrary("three", names),
  };
  const results = names.map((name) => libraries[name]);
  const broken = results.filter(({ data, error }) => data === undefined && error !== null);
  const failed = broken.length > 0;
  useEffect(() => {
    if (failed) onError();
  }, [failed, onError]);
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
            for (const { refetch } of broken) void refetch();
          }}
        >
          Retry
        </Button>
      </div>
    );
  }
  const scripts = results.flatMap(({ data }) => (data === undefined ? [] : [data]));
  if (scripts.length < names.length)
    return (
      // The app's toolbar has its own 58px row on a phone (AppToolbar).
      <div className="max-md:pb-[58px] pointer-coarse:pb-[58px]">
        <Skeleton
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Skeleton is a div.
          role="status"
          aria-label="Loading app libraries"
          className="w-full"
          style={{ height }}
        />
      </div>
    );
  return children(scripts);
}
