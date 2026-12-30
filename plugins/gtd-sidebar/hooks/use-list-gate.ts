import { useEffect, useMemo, useState } from "react";
import type { z } from "zod";
import {
  experimental_useRpcQuery as useRpcQuery,
  useRealtimeConnectionState,
} from "@get-bb/plugin-sdk/app";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";
import { READ_DEADLINE_MS } from "../lib/read-until-answered";
import { saveAnswer, useSavedAnswer } from "../lib/saved-answer";
import { useCommittedEvent } from "./use-committed-event";

/** One read the list is built from, as `useTimedRead` returns it. */
export interface ListRead {
  /** What it reads, for "Couldn’t load …". */
  name: string;
  /** `failed` means no answer yet and none on the way; a failed refresh stays `ready`. */
  state: "loading" | "ready" | "failed";
  /** This browser has the last answer, which the list draws from meanwhile. */
  saved?: boolean;
  /** Decorates its own rows only, so the list opens without it. */
  decorates?: boolean;
  /** Its Retry was pressed and has not ended. */
  retrying: boolean;
  retry(): void;
}

export const readState = (data: unknown, error: unknown): ListRead["state"] =>
  data !== undefined ? "ready" : error ? "failed" : "loading";

/** A Retry: one `press` object each, `done` once its attempt succeeded. */
interface Run {
  press?: object;
  done?: boolean;
}
const IDLE: Run = {};
/** Out of time, or its Retry failed; it counts while the read has no state of its own. */
const LATE: Run = {};

/**
 * A read with a deadline. Unanswered past it, the read has failed until it
 * answers or Retry starts it over. A press has one deadline: its attempt and
 * the state that follows a success share it, and an attempt that rejects has
 * failed at once. Only time connected to bb counts. `untimed` is for a read
 * that ends its own tries.
 */
export function useTimedRead({
  name,
  state,
  retry,
  saved = false,
  decorates = false,
  untimed = false,
}: Omit<ListRead, "retrying" | "retry"> & { untimed?: boolean; retry(): unknown }): ListRead {
  const connected = useRealtimeConnectionState() === "connected";
  const [run, setRun] = useState(IDLE);
  const { press, done } = run;
  const loading = state === "loading";
  const late = run === LATE;
  if (!loading && (late || done)) setRun(IDLE);
  const retrying = press !== undefined;
  const waiting = connected && !untimed && !late && (loading || retrying);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setRun(LATE), READ_DEADLINE_MS);
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each press gets a full deadline
  }, [waiting, press]);
  const start = useCommittedEvent(() => {
    const press = {};
    setRun({ press });
    const end = (next: Run) => () => setRun((now) => (now.press === press ? next : now));
    void Promise.resolve(retry()).then(end({ press, done: true }), end(LATE));
  });
  const shown = late && loading ? "failed" : state;
  return useMemo(
    () => ({ name, state: shown, saved, decorates, retrying, retry: start }),
    [name, shown, saved, decorates, retrying, start],
  );
}

const NO_INPUT = {};
type PlainRead =
  | "listLifecycle"
  | "listExpandedThreads"
  | "listAutomationThreads"
  | "listAutoSettle"
  | "listBlocked"
  | "listGroups";

/**
 * A backend read without input, and its state for the gate. `data` is the
 * answer, or this browser's copy of the last one; `live` is the answer alone.
 * A disabled read is not waited for.
 */
export function useListRead<Method extends PlainRead>(
  method: Method,
  name: string,
  enabled = true,
) {
  const {
    data: live,
    error,
    isFetching,
    refetch,
  } = useRpcQuery({
    contract: gtdSidebarRpcContract,
    method,
    input: NO_INPUT,
    enabled,
  });
  type Answer = NonNullable<typeof live>;
  const copy = useSavedAnswer(
    method,
    gtdSidebarRpcContract[method].output as unknown as z.ZodType<Answer>,
  );
  useEffect(() => {
    if (live !== undefined) saveAnswer(method, live);
  }, [method, live]);
  const saved = copy !== undefined;
  const state = enabled ? readState(live, error) : "ready";
  const read = useTimedRead({ name, state, saved, retry: refetch });
  return { data: live ?? copy, live, error, isFetching, read };
}

export interface ListGate {
  /** Whether the list may draw. Once true it stays true, whatever a refresh does. */
  open: boolean;
  /** Every read that places a thread has answered, so an action may go by the list. */
  known: boolean;
  /** Each of those reads has answered or draws from this browser's copy, and none failed. */
  countable: boolean;
  /** The names of the reads that failed, for "Couldn’t load …". */
  failed: string;
  retrying: boolean;
  retry(): void;
}

/**
 * The one place that decides whether the thread list can be drawn.
 *
 * A read that decides where a thread goes holds the list until it answers or
 * fails, or draws from this browser's copy of its last answer, so no thread
 * shows in one place and then jumps. A read that failed, or that went
 * unanswered past its deadline, lets the list draw and is named with Retry.
 */
export function useListGate(reads: readonly ListRead[]): ListGate {
  const placing = reads.filter((read) => !read.decorates);
  const held = placing.some((read) => read.state === "loading" && !read.saved);
  const [opened, setOpened] = useState(!held);
  if (!held && !opened) setOpened(true);
  const failed = reads.filter((read) => read.state === "failed");
  return {
    open: opened || !held,
    known: placing.every((read) => read.state === "ready"),
    countable: !held && !placing.some((read) => read.state === "failed"),
    failed: failed.map((read) => read.name).join(", "),
    retrying: reads.some((read) => read.retrying),
    retry: () => {
      for (const read of failed) read.retry();
    },
  };
}
