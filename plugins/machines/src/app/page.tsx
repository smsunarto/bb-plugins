import { Button } from "@bb-plugins/ui/button";
import { EmptyState } from "@bb-plugins/ui/empty-state";
import { Icon } from "@bb-plugins/ui/icon";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import {
  experimental_machineIconName as machineIconName,
  type PluginNavPanelProps,
} from "@get-bb/plugin-sdk/app";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import type { Machine, Pressure, Reading } from "../shared/contract.ts";
import { bytes, duration, fill, NO_MACHINES, percent, PRESSURE_TEXT } from "../shared/format.ts";
import { staleness } from "./format.ts";
import { Graph, stepAge } from "./graph.tsx";
import type { Store } from "./store.ts";
import { ListLoading, OtherList, ThreadList } from "./top-list.tsx";
import { useView } from "./use-store.ts";

const METRICS = ["cpu", "memory", "gpu", "disk"] as const;
type Metric = (typeof METRICS)[number];
/** The meter that each kind of shortage is about. */
const SHORT: Record<Pressure, Metric> = { memory: "memory", swap: "memory", cpu: "cpu" };
const LABEL: Record<Metric, string> = { cpu: "CPU", memory: "Memory", gpu: "GPU", disk: "Disk" };

const METRIC_GRID = "grid grid-cols-2 gap-x-6 gap-y-5 @2xl:grid-cols-4";
const LIST_GRID = "grid grid-cols-1 gap-x-10 gap-y-4 @3xl:grid-cols-[3fr_2fr]";

interface Value {
  share: number;
  /** What the number is a share of, or what is left of it. */
  detail: string;
}

/** Null when this machine does not tell. */
function valueOf(metric: Metric, reading: Reading): Value | null {
  if (metric === "cpu")
    return reading.cpu === null
      ? null
      : { share: reading.cpu, detail: reading.cores ? `of ${reading.cores} cores` : "" };
  if (metric === "gpu")
    return reading.gpu === null ? null : { share: reading.gpu, detail: reading.gpuNote ?? "" };
  const amount = reading[metric];
  return amount && { share: fill(amount), detail: `${bytes(amount.total - amount.used)} free` };
}

/** An hour does not change a disk, so it gets a bar in place of a graph. */
function DiskBar({ share }: { share: number }) {
  return (
    <div className="flex h-8 items-end border-b border-transparent">
      <div className="h-1 w-full overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full bg-muted-foreground"
          style={{ width: `${share * 100}%` }}
        />
      </div>
    </div>
  );
}

/** The words beside a number, or in place of one this machine does not tell. */
function detailOf(metric: Metric, reading: Reading): string {
  const value = valueOf(metric, reading);
  if (value) return value.detail;
  if (metric !== "gpu") return "Not readable";
  // The very first reading of a GPU has nothing to compare with, so it comes with the next.
  return reading.gpuNote ?? "Reading…";
}

function MetricView({ metric, machine }: { metric: Metric; machine: Machine }) {
  const [step, setStep] = useState<number | null>(null);
  const reading = machine.reading!;
  const line = (metric !== "disk" && machine.history?.[metric]) || [];
  const value = valueOf(metric, reading);
  const past = step === null ? null : (line[step] ?? null);
  const isShort = machine.pressure !== null && SHORT[machine.pressure] === metric;
  const detail = past === null ? detailOf(metric, reading) : stepAge(step!);
  return (
    <div className="min-w-0">
      <h3 className="truncate text-xs text-muted-foreground">{LABEL[metric]}</h3>
      <p className="mt-0.5 mb-2 flex h-6 min-w-0 items-baseline gap-1.5 whitespace-nowrap">
        {value && (
          <span className={cn("text-lg font-medium tabular-nums", isShort && "text-warning-text")}>
            {percent(past ?? value.share)}
          </span>
        )}
        <span
          className="min-w-0 truncate text-xs leading-6 text-muted-foreground tabular-nums"
          title={detail}
        >
          {detail}
        </span>
      </p>
      {value &&
        (metric === "disk" ? (
          <DiskBar share={value.share} />
        ) : (
          <div className={isShort ? "text-warning-text" : "text-muted-foreground"}>
            <Graph
              label={`${LABEL[metric]} over the last hour`}
              line={line}
              pointed={step}
              onPoint={setStep}
            />
          </div>
        ))}
    </div>
  );
}

function NumbersLoading() {
  return (
    <>
      <div className={METRIC_GRID}>
        {METRICS.map((metric) => (
          <div key={metric} className="min-w-0">
            <h3 className="truncate text-xs text-muted-foreground">{LABEL[metric]}</h3>
            <div className="mt-0.5 mb-2 flex h-6 items-center">
              <Skeleton className="h-4 w-24 max-w-full" />
            </div>
            <Skeleton className={cn("w-full", metric === "disk" ? "mt-7 h-1" : "h-8")} />
          </div>
        ))}
      </div>
      <div className={LIST_GRID}>
        <ListLoading title="Threads" />
        <ListLoading title="Other processes" />
      </div>
    </>
  );
}

/** One quiet line about a machine whose numbers are missing, old, or bad news. */
function stateOf(machine: Machine, now: number): { text: string; amber?: boolean } | null {
  const old = staleness(machine, now);
  if (!machine.online) {
    // Its numbers can be older than its absence, so they say their own age.
    if (old) return { text: `Offline, numbers from ${old} ago` };
    return { text: machine.seenAt ? `Offline for ${duration(now - machine.seenAt)}` : "Offline" };
  }
  if (old) return { text: `Numbers from ${old} ago` };
  return machine.pressure ? { text: PRESSURE_TEXT[machine.pressure], amber: true } : null;
}

function Problem({ children, onRetry }: { children: ReactNode; onRetry: () => void }) {
  return (
    <output className="flex min-h-7 items-center justify-between gap-3 text-xs">
      <p className="min-w-0 text-muted-foreground">{children}</p>
      <Button
        size="xs"
        variant="outline"
        className="shrink-0 max-md:h-11 pointer-coarse:h-11"
        onClick={onRetry}
      >
        Retry
      </Button>
    </output>
  );
}

/** What uses the machine. It is read apart from the numbers, so it can fail while those are fine. */
function Users({ machine, now, store }: { machine: Machine; now: number; store: Store }) {
  const { top, topProblem } = machine;
  if (!top && !topProblem && !machine.online) return null;
  return (
    <>
      {topProblem && (
        <Problem onRetry={() => void store.retry(machine.id)}>
          Couldn’t read the processes: {topProblem}.
          {top && ` These are from ${duration(now - top.at)} ago.`}
        </Problem>
      )}
      {(top || !topProblem) && (
        <div className={LIST_GRID}>
          {top ? <ThreadList rows={top.threads} /> : <ListLoading title="Threads" />}
          {top ? <OtherList rows={top.others} /> : <ListLoading title="Other processes" />}
        </div>
      )}
    </>
  );
}

function MachineSection({ machine, now, store }: { machine: Machine; now: number; store: Store }) {
  const { reading, problem } = machine;
  const state = stateOf(machine, now);
  const isPast = !machine.online || staleness(machine, now) !== null;
  return (
    <section
      data-machine={machine.id}
      className="flex flex-col gap-4 border-t border-border py-6 first:border-t-0"
    >
      <header className="flex h-6 min-w-0 items-center gap-2">
        <Icon name={machineIconName(machine.icon)} aria-hidden="true" className="size-4 shrink-0" />
        {/* The system goes to a second line, out of sight, where it does not fit beside the name. */}
        <div className="flex h-6 min-w-0 flex-1 flex-wrap items-baseline gap-x-2 overflow-hidden leading-6">
          <h2 className="max-w-full truncate text-sm leading-6 font-medium" title={machine.name}>
            {machine.name}
          </h2>
          <span className="max-w-full truncate text-xs leading-6 text-muted-foreground">
            {machine.system}
          </span>
        </div>
        {state && (
          <span
            className={cn(
              "max-w-3/5 shrink-0 truncate text-xs",
              state.amber ? "text-warning-text" : "text-muted-foreground",
            )}
            title={state.text}
          >
            {state.text}
          </span>
        )}
      </header>
      {problem && machine.online && (
        <Problem onRetry={() => void store.retry(machine.id)}>Couldn’t read: {problem}</Problem>
      )}
      {reading ? (
        <div className={cn("flex flex-col gap-4", isPast && "text-muted-foreground")}>
          <div className={METRIC_GRID}>
            {METRICS.map((metric) => (
              <MetricView key={metric} metric={metric} machine={machine} />
            ))}
          </div>
          <Users machine={machine} now={now} store={store} />
        </div>
      ) : (
        machine.online && !problem && <NumbersLoading />
      )}
    </section>
  );
}

const SCROLL =
  "overflow-y-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden h-[calc(100%+var(--plugin-page-bottom-inset,0px))] mb-[calc(-1*var(--plugin-page-bottom-inset,0px))] pb-[var(--plugin-page-bottom-inset,0px)]";

/** Brings the machine in the address to the top, once, when it is first there to show. */
function useOpenedMachine(machineId: string, machines: readonly Machine[] | null) {
  const ref = useRef<HTMLDivElement>(null);
  const shown = useRef("");
  const isThere = machines?.some((machine) => machine.id === machineId) ?? false;
  useLayoutEffect(() => {
    // Back at the plain page, the same address can be opened anew.
    if (!machineId) shown.current = "";
    if (!isThere || shown.current === machineId || !ref.current) return;
    shown.current = machineId;
    const section = ref.current.querySelector<HTMLElement>(
      `[data-machine="${CSS.escape(machineId)}"]`,
    );
    if (section) ref.current.scrollTop = section.offsetTop;
  }, [isThere, machineId]);
  return ref;
}

export function createPage(store: Store) {
  return function MachinesPage({ subPath }: PluginNavPanelProps) {
    const { machines, now, failed } = useView(store, true);
    const ref = useOpenedMachine(subPath, machines);
    return (
      <div ref={ref} className={cn("@container relative bg-background text-foreground", SCROLL)}>
        <div className="mx-auto w-full max-w-5xl px-4 pb-4 @2xl:px-8">
          {failed && (
            <div className="pt-4">
              <Problem onRetry={() => void store.reload()}>
                {machines ? "Couldn’t reach bb. These are its last numbers." : "Couldn’t reach bb."}
              </Problem>
            </div>
          )}
          {machines?.map((machine) => (
            <MachineSection key={machine.id} machine={machine} now={now} store={store} />
          ))}
          {machines?.length === 0 && <EmptyState message={NO_MACHINES} className="py-6" />}
          {!machines && !failed && (
            <output aria-label="Loading machines" className="flex flex-col gap-4 py-6">
              <Skeleton className="my-1 h-4 w-40" />
              <NumbersLoading />
            </output>
          )}
        </div>
      </div>
    );
  };
}
