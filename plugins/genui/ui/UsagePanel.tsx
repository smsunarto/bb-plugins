// The gallery's Usage page (/plugins/genui/gallery/usage, and /usage/<Group>
// for one group): how often agents used each component in this bb's threads.
// The server counts new replies when the page opens; the numbers it has show
// meanwhile, and the page asks again until that count is done.
import { useCallback, useEffect, useRef, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@bb-plugins/ui/empty";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import type { ComponentGroup, ComponentName } from "../core/catalog";
import type { ComponentUsage, UsageReport, UsageStats } from "../core/usage";
import type { rpcContract } from "../server";

/** How often the page asks while a count runs. */
const POLL_MS = 1_000;
const TOUCH = "max-md:min-h-11 pointer-coarse:min-h-11";
/** One row's columns; calls and threads need a wider page than a phone. */
const COLUMNS =
  "grid w-full grid-cols-[8.5rem_minmax(0,1fr)_3.5rem] items-center gap-3 @lg:grid-cols-[8.5rem_minmax(0,1fr)_3.5rem_3.5rem_3.5rem]";
const WIDE = "hidden @lg:block";

/** The last answer, shown at once when the page opens again. */
let last: UsageStats | null = null;

function useUsage(): {
  stats: UsageStats | null;
  /** The last request failed. */
  failed: boolean;
  refresh: () => void;
} {
  const rpc = useRpc<typeof rpcContract>();
  const [stats, setStats] = useState(last);
  const [failed, setFailed] = useState(false);
  const latest = useRef(0);
  const timer = useRef<number | undefined>(undefined);
  const ask = useCallback(
    function ask(refresh: boolean): void {
      const request = ++latest.current;
      clearTimeout(timer.current);
      const again = () => {
        if (request !== latest.current) return;
        // A hidden page stops asking and starts again when it is looked at.
        if (document.visibilityState === "visible") ask(false);
        else document.addEventListener("visibilitychange", again, { once: true });
      };
      rpc.call("usage_stats", { refresh }).then(
        (answer) => {
          last = answer;
          if (request !== latest.current) return;
          setStats(answer);
          setFailed(false);
          if (answer.scan !== null) timer.current = window.setTimeout(again, POLL_MS);
        },
        () => {
          if (request === latest.current) setFailed(true);
        },
      );
    },
    [rpc],
  );
  useEffect(() => {
    ask(false);
    return () => {
      latest.current += 1;
      clearTimeout(timer.current);
    };
  }, [ask]);
  const refresh = useCallback(() => {
    setFailed(false);
    // Without numbers this is a first load again, so it shimmers.
    setStats((shown) => (shown?.report == null ? null : shown));
    ask(true);
  }, [ask]);
  return { stats, failed, refresh };
}

export function UsagePanel({
  group,
  onOpen,
}: {
  /** Shows only this group's components; null for all. */
  group: ComponentGroup | null;
  /** Shows a component's examples. */
  onOpen: (name: ComponentName) => void;
}) {
  const { stats, failed, refresh } = useUsage();
  const report = stats?.report ?? null;
  const problem = failed || stats?.error != null;
  // A request that failed ends the polling, so nothing says the count goes on.
  const counting = !failed && stats?.scan != null;

  if (report === null) {
    if (problem) {
      return (
        <Empty size="sm" role="alert">
          <EmptyHeader>
            <EmptyTitle>Couldn&apos;t count component use</EmptyTitle>
            <EmptyDescription>{stats?.error ?? "The bb server didn't answer."}</EmptyDescription>
          </EmptyHeader>
          <Button variant="outline" size="sm" className={TOUCH} onClick={refresh}>
            Try again
          </Button>
        </Empty>
      );
    }
    return <UsageSkeleton scan={stats?.scan ?? null} />;
  }
  // The replies still being read may hold the first UI.
  if (counting && report.threadsWithUi === 0) return <UsageSkeleton scan={stats?.scan ?? null} />;

  const rows = report.components.filter((row) => group === null || row.group === group);
  const used = rows.filter((row) => row.blocks > 0);
  const unused = rows.filter((row) => row.blocks === 0);
  const status = counting
    ? "Counting new replies…"
    : stats?.error != null
      ? `Incomplete: ${stats.error}`
      : failed
        ? "Couldn't count new replies."
        : `Counted in ${count(report.threads, "thread")}.`;
  return (
    <div className="@container flex flex-col gap-6">
      <Figures report={report} />
      <div className="flex min-h-7 items-center gap-2 text-xs text-muted-foreground">
        <output className="min-w-0 truncate" title={status}>
          {status}
        </output>
        {counting ? null : (
          <CompactButton
            variant="ghost"
            size="xs"
            className={`shrink-0 ${TOUCH}`}
            onClick={refresh}
          >
            {problem ? "Try again" : "Count again"}
          </CompactButton>
        )}
      </div>
      {report.threadsWithUi === 0 ? (
        <Empty size="sm">
          <EmptyHeader>
            <EmptyTitle>
              {stats?.error == null ? "No UI in any reply yet" : "No UI in the replies counted"}
            </EmptyTitle>
            <EmptyDescription>
              {stats?.error == null
                ? "Components show here once an agent uses them in a reply."
                : "The threads that couldn't be read may hold some."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="flex flex-col gap-6">
          <Rows title="Used" rows={used} most={used[0]?.blocks ?? 0} onOpen={onOpen} />
          <Rows title="Not used" rows={unused} most={0} onOpen={onOpen} />
        </div>
      )}
    </div>
  );
}

function Figures({ report }: { report: UsageReport }) {
  const { ui, app, tool, broken } = report.blocks;
  const used = report.components.filter((row) => row.blocks > 0).length;
  const figures = [
    ["Threads with UI", report.threadsWithUi, `of ${report.threads.toLocaleString()}`],
    ["Components used", used, `of ${report.components.length}`],
    ["Blocks", ui + app, `${tool.toLocaleString()} from render_ui, ${count(app, "app")}`],
    ["Broken", broken, `of ${count(ui, "ui block")}`],
  ] as const;
  return (
    <dl className="m-0 grid grid-cols-2 gap-x-6 gap-y-4 @lg:grid-cols-4">
      {figures.map(([label, value, note]) => (
        <div key={label} className="flex min-w-0 flex-col">
          <dt className="truncate text-xs leading-5 text-muted-foreground" title={label}>
            {label}
          </dt>
          <dd className="m-0 text-xl font-semibold leading-7 tabular-nums text-foreground">
            {value.toLocaleString()}
          </dd>
          <dd className="m-0 truncate text-xs leading-5 text-subtle-foreground" title={note}>
            {note}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Components with a bar for the blocks they are in, longest first. Unused ones have no counts to show. */
function Rows({
  title,
  rows,
  most,
  onOpen,
}: {
  title: string;
  rows: readonly ComponentUsage[];
  /** The most blocks a component listed here is in, which fills the bar; 0 for a list of unused ones. */
  most: number;
  onOpen: (name: ComponentName) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <section aria-label={title} className="flex flex-col">
      <div
        className={`${COLUMNS} h-8 rounded-md bg-surface-recessed px-3 text-xs text-muted-foreground`}
      >
        <h2 className="col-span-2 m-0 truncate text-xs font-medium text-foreground">
          {title}{" "}
          <span className="font-normal tabular-nums text-muted-foreground">{rows.length}</span>
        </h2>
        {most === 0 ? null : (
          <>
            <span aria-hidden className="text-right">
              Blocks
            </span>
            <span aria-hidden className={`text-right ${WIDE}`}>
              Calls
            </span>
            <span aria-hidden className={`text-right ${WIDE}`}>
              Threads
            </span>
          </>
        )}
      </div>
      <ul className="m-0 flex list-none flex-col p-0 pt-1">
        {rows.map((row) => (
          <li key={row.name}>
            <Button
              type="button"
              variant="ghost"
              onClick={() => onOpen(row.name)}
              aria-label={`${row.name}: ${count(row.blocks, "block")}, ${count(row.calls, "call")}, ${count(row.threads, "thread")}`}
              className={`${COLUMNS} h-8 px-3 text-left font-normal max-md:h-11 pointer-coarse:h-11`}
            >
              <span className="truncate text-[13px] text-foreground" title={row.name}>
                {row.name}
              </span>
              {most === 0 ? null : (
                <>
                  <span aria-hidden className="h-1.5">
                    <span
                      className="block h-full min-w-1 rounded-full bg-primary"
                      style={{ width: `${(row.blocks / most) * 100}%` }}
                    />
                  </span>
                  <Figure value={row.blocks} />
                  <Figure value={row.calls} className={WIDE} />
                  <Figure value={row.threads} className={WIDE} />
                </>
              )}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Figure({ value, className = "" }: { value: number; className?: string }) {
  return (
    <span className={`text-right text-xs tabular-nums text-muted-foreground ${className}`}>
      {value.toLocaleString()}
    </span>
  );
}

/** The page's shape before the first numbers. The first count reads every thread, so it says how far it is. */
function UsageSkeleton({ scan }: { scan: UsageStats["scan"] }) {
  const progress =
    scan === null || scan.total === 0
      ? "Counting replies…"
      : `Counting replies: ${scan.done.toLocaleString()} of ${count(scan.total, "thread")}`;
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a loading region, not a form's output
    <div role="status" aria-label="Loading usage" className="@container flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 @lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, index) => (
          <Skeleton key={index} className="h-17" />
        ))}
      </div>
      <p className="m-0 flex min-h-7 items-center truncate text-xs tabular-nums text-muted-foreground">
        {progress}
      </p>
      <div className="flex flex-col">
        <Skeleton className="mb-1 h-8" />
        {Array.from({ length: 12 }, (_, index) => (
          <div key={index} className={`${COLUMNS} h-8 px-3 max-md:h-11 pointer-coarse:h-11`}>
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-1.5" style={{ width: `${100 - index * 7}%` }} />
            <Skeleton className="h-4" />
            <Skeleton className={`h-4 ${WIDE}`} />
            <Skeleton className={`h-4 ${WIDE}`} />
          </div>
        ))}
      </div>
    </div>
  );
}

/** "1 thread", "1,204 threads". */
function count(value: number, noun: string): string {
  return `${value.toLocaleString()} ${noun}${value === 1 ? "" : "s"}`;
}
