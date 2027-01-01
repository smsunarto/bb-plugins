import { Button } from "@bb-plugins/ui/button";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@bb-plugins/ui/item";
import { Skeleton } from "@bb-plugins/ui/skeleton";
import { Spinner } from "@bb-plugins/ui/spinner";
import type { ReactNode } from "react";
import type { View } from "../shared/contract.ts";
import { Queries, useAction, useDevCloud } from "./query.tsx";

const USE = {
  threads: "a thread is running",
  background: "background work is running",
  unread: "couldn’t check its threads",
};

const TIME = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });

function awakeWords({ use, sleepsAt }: View): string {
  if (use !== null && use !== "idle") return `Awake · ${USE[use]}`;
  if (sleepsAt === null) return "Awake";
  return `Awake · sleeps at ${TIME.format(sleepsAt)}`;
}

/** Each state in words. Null shimmers. */
const WORDS: Record<View["state"], (view: View) => string | null> = {
  checking: () => null,
  asleep: () => "Asleep",
  waking: () => "Waking up…",
  awake: awakeWords,
  sleeping: () => "Going to sleep…",
  unreachable: () => "On, but not connected to bb",
  unknown: () => "Can’t tell if it’s on",
};
const FAILED = {
  wake: "Couldn’t wake it",
  sleep: "Couldn’t shut it down",
  check: "Couldn’t check",
};

function Row(props: { words: string | null; problem?: string | null; children?: ReactNode }) {
  return (
    <div className="flex w-full min-w-0 flex-col p-1">
      <Item size="row" className="min-h-11">
        <ItemContent>
          <ItemTitle className="text-foreground">Dev Cloud</ItemTitle>
          <output className="block min-w-0">
            {props.words === null ? (
              // One line of the description's text, so nothing moves when the words arrive.
              <div className="flex h-[1lh] items-center text-xs leading-normal">
                <Skeleton aria-label="Checking" className="h-3 w-24" />
              </div>
            ) : (
              <ItemDescription title={props.words}>{props.words}</ItemDescription>
            )}
          </output>
        </ItemContent>
        <ItemActions className="shrink-0">{props.children}</ItemActions>
      </Item>
      {props.problem ? (
        <p
          role="alert"
          className="m-0 border-x border-transparent px-2 pb-1 text-xs wrap-anywhere text-destructive"
        >
          {props.problem}
        </p>
      ) : null}
    </div>
  );
}

const Retry = ({ onClick }: { onClick: () => void }) => (
  <Button size="sm" variant="outline" onClick={onClick}>
    Retry
  </Button>
);

function State() {
  const { data: view, error, isFetching, refetch } = useDevCloud();
  const wake = useAction("wake");
  const check = useAction("check");

  // While bb is away, what it said before may no longer be so.
  if (error && !isFetching)
    return (
      <Row words="State unknown" problem={`${FAILED.check}: ${error.message}`}>
        <Retry onClick={() => void refetch()} />
      </Row>
    );
  if (error || check.isPending || !view) return <Row words={null} />;

  // bb never got the press, so only this window knows that it failed.
  const lostPress = view.state === "asleep" && wake.error;
  const problem =
    view.problem ?? (lostPress ? { doing: "wake" as const, message: wake.error.message } : null);
  return (
    <Row
      words={WORDS[view.state](view)}
      problem={problem && `${FAILED[problem.doing]}: ${problem.message}`}
    >
      {view.state === "asleep" ? (
        <Button size="sm" disabled={wake.isPending} onClick={() => wake.mutate()}>
          Wake
        </Button>
      ) : null}
      {view.state === "waking" || view.state === "sleeping" ? <Spinner /> : null}
      {view.state === "unknown" ? <Retry onClick={() => check.mutate()} /> : null}
    </Row>
  );
}

/** Above the footer: what the machine does, and the button that wakes it. */
export const Panel = () => (
  <Queries>
    <State />
  </Queries>
);
