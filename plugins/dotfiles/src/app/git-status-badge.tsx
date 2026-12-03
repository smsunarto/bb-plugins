import type { ReactElement } from "react";
import { Badge } from "@bb-plugins/ui/badge";
import { Popover, PopoverContent, PopoverTrigger } from "@bb-plugins/ui/popover";
import type { ReadyOverview } from "./host-picker.tsx";

/**
 * The checkout's git state. A clean tree is a plain badge; uncommitted changes
 * open the list of changed paths, since most of them have no row in Files.
 * `branch: null` means git status failed, which is not the same as clean.
 */
export function GitStatusBadge({
  overview,
  className,
}: {
  readonly overview: ReadyOverview;
  readonly className?: string;
}): ReactElement {
  if (overview.branch === null) {
    return (
      <Badge variant="warning" className={className}>
        git unavailable
      </Badge>
    );
  }
  const entries = overview.gitEntries;
  if (entries.length === 0) {
    return (
      <Badge variant="count" className={className}>
        clean
      </Badge>
    );
  }
  return (
    <Popover>
      <PopoverTrigger
        className={`relative rounded-md max-md:pointer-coarse:after:absolute max-md:pointer-coarse:after:-inset-x-1 max-md:pointer-coarse:after:-inset-y-3 max-md:pointer-coarse:after:content-[''] ${className ?? ""}`}
        aria-label={`${entries.length} uncommitted ${entries.length === 1 ? "change" : "changes"}: show paths`}
      >
        <Badge variant="count">{entries.length} dirty</Badge>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 max-w-[calc(100vw-2rem)] p-0">
        <div
          className="truncate border-b border-border px-3 py-2 text-xs font-medium text-foreground"
          title={`Uncommitted changes on ${overview.branch}`}
        >
          Uncommitted changes on {overview.branch}
        </div>
        <ul className="max-h-72 overflow-y-auto py-1 font-mono text-xs">
          {entries.map((entry) => (
            <li key={entry.path} className="flex min-w-0 gap-2 px-3 py-1">
              <span className="w-5 shrink-0 text-muted-foreground">{entry.status}</span>
              <span className="min-w-0 truncate text-foreground" title={entry.path}>
                {entry.path}
              </span>
            </li>
          ))}
        </ul>
      </PopoverContent>
    </Popover>
  );
}
