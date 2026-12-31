// The gallery's Usage page (/plugins/genui/gallery/usage, and /usage/<Group>
// for one group): how often agents used each component in this bb's threads.
// The server counts new replies when the page opens; the numbers it has show
// meanwhile, and the page asks again until that count is done.
import { QueryClient, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { Button, CompactButton } from "@bb-plugins/ui/button";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@bb-plugins/ui/empty";
import type { ComponentGroup, ComponentName } from "../core/catalog";
import type { ComponentUsage, UsageReport, UsageStats } from "../core/usage";
import type { rpcContract } from "../server";
import { COLUMNS, count, STATUS_ROW, UsageSkeleton, WIDE } from "./UsageSkeleton";

/** How often the page asks while a count runs. */
const POLL_MS = 1_000;
const TOUCH = "max-md:min-h-11 pointer-coarse:min-h-11";

/** Keeps the last numbers, shown at once when the page opens again. */
const cache = new QueryClient();
const queryKey = ["genui-usage"];

/** Clears cached usage query state (used by unit tests between cases). */
export function resetUsageCache(): void {
  cache.clear();
}

/** The server answered that it has no numbers, and why. */
class CountError extends Error {}

function useUsage(): {
  stats: UsageStats | undefined;
  /** Why the last request failed, until the next one answers; null when it didn't. */
  failure: string | null;
  /** Whether a count the person asked for has yet to answer. */
  asking: boolean;
  refresh: () => void;
} {
  const rpc = useRpc<typeof rpcContract>();
  const connected = useRealtimeConnectionState() === "connected";
  const ask = async (refresh: boolean): Promise<UsageStats> => {
    const answer = await rpc.call("usage_stats", { refresh });
    // As an error it leaves the numbers of an earlier answer in place.
    if (answer.report === null && answer.error !== null) throw new CountError(answer.error);
    return answer;
  };
  const options = {
    queryKey,
    queryFn: () => ask(false),
    retry: false,
    // bb may be on this machine, so the browser being offline says nothing about it.
    networkMode: "always",
    gcTime: Infinity,
  } as const;
  const { data, error, isFetching } = useQuery(
    {
      ...options,
      // The first request doesn't wait for the live connection; asking again does, and starts anew with it.
      enabled: ({ state }) => connected || (state.data === undefined && state.status !== "error"),
      refetchOnWindowFocus: false,
      // Pauses while the page is hidden.
      refetchInterval: ({ state }) =>
        state.status !== "error" && state.data?.scan != null ? POLL_MS : false,
    },
    cache,
  );
  const [asking, setAsking] = useState(false);
  const refresh = async () => {
    setAsking(true);
    // A request already under way didn't ask for a new count.
    await cache.cancelQueries({ queryKey });
    await cache.fetchQuery({ ...options, queryFn: () => ask(true) }).catch(() => {});
    setAsking(false);
  };
  const failed = error !== null && !isFetching;
  return {
    stats: data,
    failure: !failed
      ? null
      : error instanceof CountError
        ? error.message
        : "The bb server didn't answer.",
    asking,
    refresh: () => void refresh(),
  };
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
  const { stats, failure, asking, refresh } = useUsage();
  const report = stats?.report ?? null;
  const problem = failure !== null || stats?.error != null;
  // A request that failed ends the polling, so nothing says the count goes on.
  const counting = asking || (failure === null && stats?.scan != null);

  if (report === null) {
    if (failure !== null) {
      return (
        <Empty size="sm" role="alert">
          <EmptyHeader>
            <EmptyTitle>Couldn&apos;t count component use</EmptyTitle>
            <EmptyDescription>{failure}</EmptyDescription>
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
    : failure !== null
      ? "Couldn't count new replies."
      : stats?.error != null
        ? `Incomplete: ${stats.error}`
        : `Counted in ${count(report.threads, "thread")}.`;
  return (
    <div className="@container flex flex-col gap-6">
      <Figures report={report} />
      <div className={STATUS_ROW}>
        <output className="min-w-0 truncate" title={status}>
          {status}
        </output>
        {counting ? null : (
          <CompactButton
            variant="ghost"
            size="xs"
            className={`shrink-0 text-xs ${TOUCH}`}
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
              {problem ? "No UI in the replies counted" : "No UI in any reply yet"}
            </EmptyTitle>
            <EmptyDescription>
              {problem
                ? "The replies that couldn't be counted may hold some."
                : "Components show here once an agent uses them in a reply."}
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
