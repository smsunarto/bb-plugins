/**
 * The banner above a Captain's composer. bb mounts composer banners on every thread, so this
 * reads one shared, cached list of Captain ids first. On a Captain's it then reads the queue and
 * the tasks, and `BannerList` draws them. On any other it asks only whether the thread is crew the
 * user stopped, and otherwise renders nothing.
 */
import { useComposer, useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useRef, useState } from "react";
import { prepareQueue } from "../contract/queue.ts";
import { Button } from "@bb-plugins/ui/button";
import { usePageVisible } from "./banner-actions.tsx";
import { BannerList, type ReadProblem } from "./banner-list.tsx";
import { StepRequestsProvider, useStepRequests } from "./banner-steps.tsx";
import { NO_INPUT } from "./collapsed-storage.ts";
import { useNow } from "./item-controls.tsx";
import { useOverviewOnOpen } from "./overview-default.ts";
import { useCaptainMutation, useCaptainQuery } from "./rpc-hooks.ts";
import { StoppedStrip } from "./stopped.tsx";
import { activeWorkTasks } from "./task-status.tsx";

export function NeedsYouBanner() {
  const { scope } = useComposer();
  return scope.kind === "thread" ? <CaptainGate threadId={scope.threadId} /> : null;
}

function MaintenanceBanner() {
  const status = useCaptainQuery("maintenanceStatus", NO_INPUT);
  const d = status.data;
  const { refetch } = status;
  const visible = usePageVisible();
  const connected = useRealtimeConnectionState() === "connected";
  const wasVisible = useRef(visible);
  useEffect(() => {
    const restored = !wasVisible.current && visible;
    wasVisible.current = visible;
    if (!visible || !connected) return;
    // BB invalidates live queries on reconnect. A visibility change alone needs a fresh read.
    if (restored) void refetch();
    const timer = window.setInterval(() => void refetch(), 30000);
    return () => window.clearInterval(timer);
  }, [refetch, visible, connected]);
  return (
    <section
      data-bb-plugin="captain"
      className="flex max-h-[52dvh] min-w-0 flex-col gap-1 overflow-y-auto px-3 py-2 text-sm [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      <strong className="shrink-0 truncate">Captain maintenance is on</strong>
      {status.error && (
        <p data-captain-prose="" role="alert">
          Status unavailable. Check maintenance status in the CLI.
        </p>
      )}
      {d?.enabled && (
        <>
          <p data-captain-prose="" className="[overflow-wrap:anywhere]">
            {d.actor} · {d.at !== null && new Date(d.at).toISOString()} ·{" "}
            {d.reason || "No reason given"}
          </p>
          <p data-captain-prose="">Blocked: {d.blocked}</p>
          <p data-captain-prose="">Recovery: {d.stage}</p>
          <p data-captain-prose="">
            Rollback: {d.rollback}. {d.warning}
          </p>
          <p data-captain-prose="">{d.operator}</p>
          {d.decisions
            .filter((row) => row.state === "open" || row.state === "expired")
            .map((row) => (
              <DecisionControls key={row.id} row={row} closed={d.rollback === "closed"} />
            ))}
        </>
      )}
    </section>
  );
}

function DecisionControls({
  row,
  closed,
}: {
  row: import("../contract/rpc.ts").RecoveryDecision;
  closed: boolean;
}) {
  const mutation = useCaptainMutation("answerMaintenance");
  const [message, setMessage] = useState("");
  const [locked, setLocked] = useState(false);
  const [expired, setExpired] = useState(() => row.expiresAt <= Date.now());
  useEffect(() => {
    const timer = setTimeout(() => setExpired(true), Math.max(0, row.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [row.expiresAt]);
  const blocked = closed && row.action === "rollback";
  const expiry = `${expired || row.state === "expired" ? "Expired" : "Expires"} ${new Date(row.expiresAt).toISOString()}${blocked ? " · Rollback closed" : ""}`;
  async function answer(choice: "approved" | "rejected") {
    setLocked(true);
    setMessage("Recording…");
    try {
      const { id, incident, head, action, expiresAt } = row;
      await mutation.mutate({ id, incident, head, action, expiresAt, answer: choice });
      setMessage("Decision " + choice);
    } catch (error) {
      setLocked(false);
      setMessage(error instanceof Error ? error.message : "Check maintenance status");
    }
  }
  return (
    <div className="flex shrink-0 flex-col gap-1 border-t py-2">
      <p data-captain-prose="" className="break-all">
        Operator decision · {row.incident} · {row.action} · {row.head}
      </p>
      <span className="truncate" title={expiry}>
        {expiry}
      </span>
      {message && (
        <output className="truncate" title={message}>
          {message}
        </output>
      )}
      <div className="flex gap-2">
        {(["approved", "rejected"] as const).map((choice) => (
          <Button
            key={choice}
            variant="outline"
            className="min-h-11 min-w-11 truncate"
            disabled={
              locked || expired || row.state === "expired" || (blocked && choice === "approved")
            }
            onClick={() => void answer(choice)}
          >
            {choice === "approved" ? "Approve" : "Reject"}
          </Button>
        ))}
      </div>
    </div>
  );
}
function CaptainGate({ threadId }: { threadId: string }) {
  const captains = useCaptainQuery("captains", NO_INPUT);
  const isCaptain = captains.data === undefined ? null : captains.data.ids.includes(threadId);
  return (
    <>
      {isCaptain && captains.data?.maintenance && <MaintenanceBanner />}
      <OverviewOnOpen threadId={threadId} isCaptain={isCaptain} />
      {isCaptain && <Banner key={threadId} captainId={threadId} />}
      {isCaptain === false && captains.data!.ids.length > 0 && (
        <StoppedStrip key={threadId} threadId={threadId} />
      )}
    </>
  );
}

/**
 * Rides on the banner's slot, mounted on every thread before bb says which
 * are Captains, so a panel opened meanwhile still lands on Overview.
 */
function OverviewOnOpen({ threadId, isCaptain }: { threadId: string; isCaptain: boolean | null }) {
  const anchor = useOverviewOnOpen(threadId, isCaptain);
  return isCaptain === false ? null : <span ref={anchor} hidden data-captain-overview-anchor="" />;
}

type Failure = { code: string; message: string } | null;

/**
 * A read's error, but not that of a read a harness left out: the prompt banner contract mounts
 * this with only some of its reads.
 */
const failure = (error: Failure): string | null =>
  error === null ||
  (error.code === "unknown_method" && error.message.includes("renderSlot options.rpc"))
    ? null
    : error.message;

type Read<T> = {
  data: T | undefined;
  error: Failure;
  isFetching: boolean;
  refetch: () => unknown;
};

/**
 * A read that has never succeeded drops its error while it is tried again. Keep it until the
 * read settles, so pressing Retry doesn't take the strip, or the whole banner, away.
 */
function useSteadyRead<T>({ data, error, isFetching, refetch }: Read<T>): Read<T> {
  const [last, setLast] = useState<Failure>(null);
  if (error !== null && error.message !== last?.message) setLast(error);
  return {
    data,
    error: error ?? (data === undefined && isFetching ? last : null),
    isFetching,
    refetch,
  };
}

function Banner({ captainId }: { captainId: string }) {
  const input = useMemo(() => ({ captainId }), [captainId]);
  const asks = useSteadyRead(useCaptainQuery("asks", input));
  const crew = useSteadyRead(useCaptainQuery("crew", input));
  const notes = useSteadyRead(useCaptainQuery("notes", input));
  const tasks = useSteadyRead(useCaptainQuery("activeTasks", input));
  const now = useNow([asks.data?.items, crew.data?.items, notes.data?.items]);
  const prepared = useMemo(
    () => prepareQueue(asks.data, crew.data, notes.data, now),
    [asks.data, crew.data, notes.data, now],
  );
  const stepRequests = useStepRequests(crew, asks);
  const active = useMemo(() => activeWorkTasks(tasks.data?.tasks), [tasks.data]);
  // Any read can hold the row that was open, so the first paint waits for all three.
  if ([asks, crew, notes].some((read) => read.data === undefined && read.error === null))
    return null;
  const problem = (
    read: Read<unknown>,
    what: string,
    /** The read worked, but left this out, and why. */
    missing: string | null = null,
  ): ReadProblem[] => {
    const reason = missing ?? failure(read.error);
    const load = read.data === undefined || missing !== null;
    return reason === null
      ? []
      : [
          {
            text: `Couldn’t ${load ? "load" : "refresh"} ${what}`,
            reason,
            retry: () => void read.refetch(),
            retrying: read.isFetching,
          },
        ];
  };
  const unavailable = tasks.data?.unavailable ?? [];
  return (
    <StepRequestsProvider value={stepRequests}>
      <BannerList
        captainId={captainId}
        prepared={prepared}
        tasks={
          tasks.data === undefined && failure(tasks.error) === tasks.error ? undefined : active
        }
        problems={[
          ...problem(asks, "questions"),
          ...problem(crew, "crew"),
          ...problem(notes, "updates"),
          ...problem(tasks, "tasks"),
          ...(tasks.error === null ? problem(tasks, "crew", tasks.data?.crewError ?? null) : []),
          ...(unavailable.length > 0
            ? problem(tasks, unavailable.join(", "), "Its tasks are missing from this list")
            : []),
        ]}
        refetch={(read) => void { asks, crew, notes }[read].refetch()}
        snoozed={
          prepared.allItems.filter(
            ({ snoozedUntil }) => snoozedUntil !== null && snoozedUntil > now,
          ).length
        }
        now={now}
      />
    </StepRequestsProvider>
  );
}
