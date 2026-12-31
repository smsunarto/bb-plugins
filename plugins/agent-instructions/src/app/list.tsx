import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { Checkbox } from "@bb-plugins/ui/checkbox";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Switch } from "@bb-plugins/ui/switch";
import { useState, type ReactNode } from "react";
import { cn } from "@bb-plugins/ui/utils";
import { Hint } from "./hint.tsx";
import { Act, Nothing, PageLink, SCROLL, TOUCH } from "./page.tsx";
import type { Route } from "./routes.ts";

export interface Line {
  key: string;
  name: string;
  says: string;
  route: Route;
  size: string;
  on: boolean;
  /** Shown as a warning beside the name, with this text on hover. */
  warning?: string | undefined;
  readBy?: ReactNode;
}

const NAME = "@3xl:w-50 @3xl:shrink-0";
const READ_BY = "w-56 shrink-0 @max-3xl:hidden";
const SIZE = "w-14 shrink-0 text-right tabular-nums @max-3xl:hidden";

const LINE =
  "flex min-h-10 min-w-0 items-center gap-3 border-b border-border px-5 @max-3xl:min-h-18 @max-3xl:px-4";

/** The headings. The line stays above the rows when a narrow page drops them. */
const Head = ({ readBy }: { readBy: boolean }) => (
  <div className="shrink-0 border-b border-border">
    <div className="flex h-8 items-center gap-3 px-5 text-xs text-muted-foreground @max-3xl:hidden">
      <span className="w-4 shrink-0" />
      <span className="w-3.5 shrink-0" />
      <span className={NAME}>Name</span>
      <span className="min-w-0 flex-1">What it says</span>
      {readBy && <span className={READ_BY}>Read by</span>}
      <span className={SIZE}>Size</span>
      <span className="w-8 shrink-0">On</span>
    </div>
  </div>
);

/** The table while it loads, with its headings and rows where they will be. */
export function LineSkeletons({ readBy = false, rows }: { readBy?: boolean; rows: number }) {
  return (
    <div
      className="@container flex min-h-0 flex-1 flex-col overflow-hidden"
      aria-busy="true"
      aria-label="Loading"
    >
      <Head readBy={readBy} />
      <ul>
        {Array.from({ length: rows }, (_, index) => (
          <li key={index} className={LINE}>
            <Skeleton className="size-4 shrink-0 @max-3xl:hidden" />
            <Skeleton className="size-3.5 shrink-0 @max-3xl:hidden" />
            <div className="flex min-w-0 flex-1 flex-col gap-2.5 @3xl:flex-row @3xl:items-center @3xl:gap-3">
              <span className={NAME}>
                <Skeleton className="h-3.5 w-32" />
              </span>
              <span className="min-w-0 @3xl:flex-1">
                <Skeleton className="h-3.5 w-3/5" />
              </span>
              {readBy && (
                <span className={READ_BY}>
                  <Skeleton className="h-6 w-20" />
                </span>
              )}
            </div>
            <Skeleton className="h-4.5 w-8 shrink-0 rounded-full" />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The rules or skills table: a grid on a wide page, two lines a row on a narrow one. */
export function Lines({
  icon,
  noun,
  lines,
  empty,
  readBy = false,
  disabled,
  onToggle,
  onDelete,
}: {
  icon: string;
  /** One of them, such as "rule". */
  noun: string;
  lines: readonly Line[];
  empty: string;
  readBy?: boolean;
  disabled: boolean;
  onToggle: (keys: string[], on: boolean) => Promise<unknown>;
  onDelete: (keys: string[]) => Promise<unknown>;
}) {
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState(false);
  // A row that left the list, by search or deletion, is no longer picked.
  const chosen = lines.filter(({ key }) => picked.has(key));
  const all = chosen.length > 0 && chosen.every(({ on }) => !on);
  const run = async (work: Promise<unknown>) => {
    setBusy(true);
    try {
      await work;
      setPicked(new Set());
    } finally {
      setBusy(false);
    }
  };
  const keys = chosen.map(({ key }) => key);
  return (
    <div className="@container relative flex min-h-0 flex-1 flex-col">
      <Head readBy={readBy} />
      <ul className={cn("min-h-0 flex-1 pb-24", SCROLL)}>
        {lines.map((line) => (
          <li
            key={line.key}
            data-picked={picked.has(line.key) || undefined}
            className={cn("relative hover:bg-state-hover data-picked:bg-primary/10", LINE)}
          >
            <PageLink route={line.route} label={line.name} className="absolute inset-0" />
            <Checkbox
              aria-label={`Select ${line.name}`}
              checked={picked.has(line.key)}
              disabled={disabled}
              onCheckedChange={(checked) =>
                setPicked((now) => {
                  const next = new Set(now);
                  if (checked === true) next.add(line.key);
                  else next.delete(line.key);
                  return next;
                })
              }
              className="relative z-10 data-[state=checked]:border-primary data-[state=checked]:bg-primary data-[state=checked]:text-primary-foreground @max-3xl:hidden"
            />
            <Icon
              name={icon}
              className={cn(
                "size-3.5 shrink-0 text-muted-foreground @max-3xl:hidden",
                !line.on && "opacity-50",
              )}
              aria-hidden
            />
            <div
              className={cn(
                "flex min-w-0 flex-1 flex-col gap-1 @3xl:flex-row @3xl:items-center @3xl:gap-3",
                !line.on && "opacity-50",
              )}
            >
              <div className={cn("flex min-w-0 items-center gap-2", NAME)}>
                <span className="truncate font-medium @max-3xl:text-[15px]" title={line.name}>
                  {line.name}
                </span>
                {line.warning !== undefined && (
                  <Hint label={line.warning}>
                    <span
                      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- it holds an icon.
                      role="img"
                      aria-label={line.warning}
                      className="relative z-10 flex size-5 shrink-0 items-center justify-center"
                    >
                      <Icon name="AlertTriangle" className="size-3.5 text-warning" aria-hidden />
                    </span>
                  </Hint>
                )}
                {readBy && (
                  <span className="ml-auto flex max-w-1/2 shrink-0 justify-end @3xl:hidden">
                    {line.readBy}
                  </span>
                )}
              </div>
              <span
                className="min-w-0 truncate text-muted-foreground @3xl:flex-1"
                title={line.says}
              >
                {line.says}
              </span>
              {readBy && <span className={cn("flex min-w-0", READ_BY)}>{line.readBy}</span>}
              <span className={cn("text-xs text-muted-foreground", SIZE)}>{line.size}</span>
            </div>
            <Switch
              aria-label={`${line.name} on`}
              checked={line.on}
              disabled={disabled || busy}
              onCheckedChange={(on) => void onToggle([line.key], on)}
              className="relative z-10"
            />
          </li>
        ))}
        {lines.length === 0 && (
          <li>
            <Nothing>{empty}</Nothing>
          </li>
        )}
      </ul>
      {chosen.length > 0 && (
        <div
          role="toolbar"
          aria-label={`Selected ${noun}s`}
          className="absolute bottom-4 left-1/2 z-20 flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-lg border border-border bg-popover py-2 pr-2 pl-4 shadow-lg"
        >
          <span className="mr-8 truncate">
            {chosen.length} {noun}
            {chosen.length === 1 ? "" : "s"} selected
          </span>
          <Act icon="ai/off" disabled={busy} onClick={() => void run(onToggle(keys, all))}>
            {all ? "Turn on" : "Turn off"}
          </Act>
          <Act
            icon="Trash2"
            variant="destructive"
            disabled={busy}
            onClick={() => void run(onDelete(keys))}
          >
            Delete
          </Act>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            tone="muted"
            aria-label="Clear the selection"
            className={TOUCH}
            onClick={() => setPicked(new Set())}
          >
            <Icon name="X" className="size-3.5" aria-hidden />
          </Button>
        </div>
      )}
    </div>
  );
}

/** What someone would call it at a glance: the first line that says something. */
export const firstLine = (text: string): string =>
  text
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*(?:#{1,6}|[-*+]|\d+[.)])\s+/, "")
        .replace(/[*_`]{1,3}/g, "")
        .trim(),
    )
    .find((line) => line !== "") ?? "";

/** 1,056 or 12.8k characters. */
export const sizeOf = (characters: number): string =>
  characters < 10_000
    ? characters.toLocaleString("en-US")
    : `${(characters / 1000).toFixed(1).replace(/\.0$/, "")}k`;
