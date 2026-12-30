import { Button } from "@bb-plugins/ui/button";
import { ScopeChip, splitTitleScope } from "@bb-plugins/ui/scope-chip";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { cn } from "@bb-plugins/ui/utils";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { type ReactNode, useState } from "react";
import type { OtherLoad, ThreadLoad } from "../shared/contract.ts";
import { bytes, percent } from "../shared/format.ts";

/** Rows shown before "Show all". */
const FEW = 5;
const NUMBER = "w-14 shrink-0 text-right tabular-nums";
const ROW = "flex h-7 items-center gap-2";

/** Under one percent is still some. */
const cpu = (share: number) => (share > 0 && share < 0.01 ? "<1%" : percent(share));

function Numbers({ load }: { load: { cpu: number; memory: number } }) {
  return (
    <>
      <span className={NUMBER}>{cpu(load.cpu)}</span>
      <span className={cn(NUMBER, "text-muted-foreground")}>{bytes(load.memory)}</span>
    </>
  );
}

function List<Row>(props: {
  title: string;
  rows: readonly Row[];
  empty: string;
  render: (row: Row) => ReactNode;
}) {
  const [all, setAll] = useState(false);
  const { rows } = props;
  const shown = all ? rows : rows.slice(0, FEW);
  return (
    <section className="min-w-0 text-xs">
      <div className="flex h-7 items-center gap-2 text-muted-foreground">
        <h3 className="min-w-0 flex-1 truncate font-medium">{props.title}</h3>
        <span className={NUMBER}>CPU</span>
        <span className={NUMBER}>Memory</span>
      </div>
      {rows.length === 0 ? (
        <p className={cn(ROW, "text-muted-foreground")}>{props.empty}</p>
      ) : (
        <ul>{shown.map(props.render)}</ul>
      )}
      {rows.length > FEW && (
        <Button
          size="xs"
          variant="ghost"
          className="-ms-2 text-muted-foreground max-md:h-11 pointer-coarse:h-11"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? "Show fewer" : `Show all ${rows.length}`}
        </Button>
      )}
    </section>
  );
}

/** The title as the sidebar draws it, with its leading `[Scope]` as a chip. */
function Title({ children: title }: { children: string }) {
  const parts = splitTitleScope(title);
  return (
    <span className="flex min-w-0 items-baseline gap-1.5">
      {parts && <ScopeChip scope={parts.scope} />}
      <span className="min-w-0 truncate">{parts ? parts.rest : title}</span>
    </span>
  );
}

/** One thread. On a Mac, threads in one checkout share a line, which names and opens each of them. */
function ThreadRow({ load }: { load: ThreadLoad }) {
  const navigate = useBbNavigate();
  return (
    <li className={cn(ROW, "max-md:h-11 pointer-coarse:h-11")}>
      <span className="flex h-full min-w-0 flex-1 items-center gap-1.5">
        {load.folder !== null && (
          <span className="truncate" title={load.folder.name}>
            An agent in {load.folder.name}
          </span>
        )}
        {load.threads.map((thread, index) => (
          <span key={thread.id} className="flex h-full min-w-0 items-center gap-1.5">
            {index > 0 && <span className="shrink-0 text-muted-foreground">+</span>}
            <a
              href={navigate.experimental_threadHref(thread.id)}
              title={thread.title}
              className="flex h-full min-w-0 items-center rounded-sm underline-offset-2 max-md:min-w-11 pointer-coarse:min-w-11 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              <Title>{thread.title}</Title>
            </a>
          </span>
        ))}
      </span>
      <Numbers load={load} />
    </li>
  );
}

export function ThreadList({ rows }: { rows: readonly ThreadLoad[] }) {
  return (
    <List
      title="Threads"
      rows={rows}
      empty="No thread is running here."
      render={(load) => (
        <ThreadRow
          key={load.folder?.id ?? load.threads.map((thread) => thread.id).join()}
          load={load}
        />
      )}
    />
  );
}

export function OtherList({ rows }: { rows: readonly OtherLoad[] }) {
  return (
    <List
      title="Other processes"
      rows={rows}
      empty="Nothing else is using much."
      render={(load) => (
        <li key={load.name} className={ROW}>
          <span className="flex min-w-0 flex-1 items-center gap-1.5">
            <span className="truncate" title={load.name}>
              {load.name}
            </span>
            {load.processes > 1 && (
              <span className="shrink-0 text-muted-foreground">×{load.processes}</span>
            )}
          </span>
          <Numbers load={load} />
        </li>
      )}
    />
  );
}

export function ListLoading({ title }: { title: string }) {
  return (
    <div className="min-w-0 text-xs">
      <h3 className="flex h-7 items-center truncate font-medium text-muted-foreground">{title}</h3>
      {["w-3/5", "w-2/5", "w-1/2"].map((width) => (
        <div key={width} className={ROW}>
          <span className="flex-1">
            <Skeleton className={cn("h-3", width)} />
          </span>
          <Skeleton className="h-3 w-8" />
          <Skeleton className="h-3 w-12" />
        </div>
      ))}
    </div>
  );
}
