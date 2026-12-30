import { Button } from "@bb-plugins/ui/button";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import {
  type ExperimentalSidebarFooterDisclosureProps,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import type { Machine } from "../shared/contract.ts";
import { duration, fill, percent } from "../shared/format.ts";
import { staleness } from "./format.ts";
import type { Store } from "./store.ts";
import { useLook } from "./use-store.ts";

export const PAGE_PATH = "machines";

const NUMBER = "w-14 shrink-0 text-right tabular-nums";
const ROW = "flex h-7 items-center gap-2";
/** The hover fill reaches past the text on both sides, so the text stays in line with the rest. */
const ROW_BUTTON =
  "-mx-2 flex h-7 w-[calc(100%+1rem)] items-center gap-2 rounded-md px-2 text-left hover:bg-state-hover focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none max-md:h-11 pointer-coarse:h-11";

/** What stands in place of the two numbers when they are not of now. */
function stateOf(machine: Machine, now: number): string | null {
  if (!machine.online)
    return machine.seenAt ? `Offline for ${duration(now - machine.seenAt)}` : "Offline";
  if (machine.reading) {
    const old = staleness(machine, now);
    return old && `Read ${old} ago`;
  }
  return machine.problem && "Couldn’t read";
}

function MachineRow(props: { machine: Machine; now: number; onOpen: () => void }) {
  const { machine, now } = props;
  const { reading, pressure } = machine;
  const state = stateOf(machine, now);
  return (
    <li>
      <button
        type="button"
        className={cn(ROW_BUTTON, !machine.online && "text-muted-foreground")}
        onClick={props.onOpen}
      >
        <span className="min-w-0 flex-1 truncate" title={machine.name}>
          {machine.name}
        </span>
        {state ? (
          <span className="shrink-0 text-muted-foreground">{state}</span>
        ) : reading ? (
          <>
            <span className={cn(NUMBER, pressure === "cpu" && "text-warning")}>
              {reading.cpu === null ? "–" : percent(reading.cpu)}
            </span>
            <span
              className={cn(
                NUMBER,
                (pressure === "memory" || pressure === "swap") && "text-warning",
              )}
            >
              {reading.memory ? percent(fill(reading.memory)) : "–"}
            </span>
          </>
        ) : (
          <NumbersLoading />
        )}
      </button>
    </li>
  );
}

function NumbersLoading() {
  return (
    <>
      <span className={cn(NUMBER, "flex justify-end")}>
        <Skeleton className="h-3 w-8" />
      </span>
      <span className={cn(NUMBER, "flex justify-end")}>
        <Skeleton className="h-3 w-8" />
      </span>
    </>
  );
}

/** What the footer icon opens above its row: every machine on one line. */
export function createPanel(store: Store) {
  return function Panel({ dismiss }: ExperimentalSidebarFooterDisclosureProps) {
    const { machines, now, failed } = useLook(store);
    const navigate = useBbNavigate();
    const open = (machineId?: string) => {
      dismiss();
      navigate.toPluginPanel(PAGE_PATH, machineId ? { subPath: machineId } : undefined);
    };
    return (
      <div className="flex flex-col p-3 text-xs text-popover-foreground">
        <div className={cn(ROW, "text-muted-foreground")}>
          <h3 className="min-w-0 flex-1 truncate font-medium">Machines</h3>
          <span className={NUMBER}>CPU</span>
          <span className={NUMBER}>Memory</span>
        </div>
        {machines ? (
          <ul>
            {machines.map((machine) => (
              <MachineRow
                key={machine.id}
                machine={machine}
                now={now}
                onOpen={() => open(machine.id)}
              />
            ))}
          </ul>
        ) : failed ? (
          <div className="flex min-h-7 items-center justify-between gap-2">
            <p className="min-w-0 text-muted-foreground">Couldn’t reach bb.</p>
            <Button
              size="xs"
              variant="outline"
              className="shrink-0 max-md:h-11 pointer-coarse:h-11"
              onClick={() => void store.reload()}
            >
              Retry
            </Button>
          </div>
        ) : (
          <output className="block" aria-label="Loading machines">
            {["w-20", "w-24", "w-16"].map((width) => (
              <div key={width} className={ROW}>
                <span className="flex-1">
                  <Skeleton className={cn("h-3", width)} />
                </span>
                <NumbersLoading />
              </div>
            ))}
          </output>
        )}
        <button
          type="button"
          className={cn(ROW_BUTTON, "text-muted-foreground")}
          onClick={() => open()}
        >
          Details
        </button>
      </div>
    );
  };
}
