import { useEffect, useMemo, useState } from "react";
import type { z } from "zod";
import {
  experimental_useRpcQuery as useRpcQuery,
  useRealtimeConnectionState,
} from "@get-bb/plugin-sdk/app";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";
import { saveAnswer, useSavedAnswer } from "../lib/saved-answer";
import { useCommittedEvent } from "./use-committed-event";

/** How long a connected read may go unanswered before it counts as failed. */
export const READ_DEADLINE_MS = 5_000;

/** One read the list is built from. */
export interface ListRead {
  /** What it reads, for "Couldn’t load …". */
  name: string;
  /** `failed` means no answer yet and none on the way; a failed refresh stays `ready`. */
  state: "loading" | "ready" | "failed";
  /** This browser has the last answer, which the list draws from meanwhile. */
  saved?: boolean;
  /** Decorates its own rows only, so the list opens without it. */
  decorates?: boolean;
  /** bb is still starting the plugin that answers it, so no deadline runs. */
  starting?: boolean;
  retry(): unknown;
}

export const readState = (data: unknown, error: unknown): ListRead["state"] =>
  data !== undefined ? "ready" : error ? "failed" : "loading";

const NO_INPUT = {};
type PlainRead =
  | "listLifecycle"
  | "listExpandedThreads"
  | "listAutomationThreads"
  | "listAutoSettle"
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
  const read = useMemo<ListRead>(
    () => ({ name, state, saved, retry: refetch }),
    [name, state, saved, refetch],
  );
  return { data: live ?? copy, live, error, isFetching, read };
}

export interface ListGate {
  /** Whether the list may draw. Once true it stays true, whatever a refresh does. */
  open: boolean;
  /** Every read that places a thread has answered, so an action may go by the list. */
  known: boolean;
  /** The connected deadline passed with reads still out; they count as failed. */
  late: boolean;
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
 * unanswered past the deadline, lets the list draw and is named with Retry.
 * The deadline runs only while bb is connected.
 */
export function useListGate(reads: readonly ListRead[]): ListGate {
  const connected = useRealtimeConnectionState() === "connected";
  const [opened, setOpened] = useState(false);
  const [late, setLate] = useState(false);
  /** The Retry still running, one object per press. */
  const [run, setRun] = useState<object | null>(null);
  const loading = reads.some((read) => read.state === "loading" && !read.starting);
  const open =
    opened ||
    late ||
    !reads.some((read) => read.state === "loading" && !read.saved && !read.decorates);
  if (open && !opened) setOpened(true);
  if (late && !loading) setLate(false);
  const waiting = connected && (loading || run !== null);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => {
      setLate(true);
      setRun(null);
    }, READ_DEADLINE_MS);
    return () => clearTimeout(timer);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each Retry gets a full deadline
  }, [waiting, run]);
  const failed = reads.filter(
    (read) => read.state === "failed" || (late && read.state === "loading" && !read.starting),
  );
  const retry = useCommittedEvent(() => {
    const pressed = {};
    setRun(pressed);
    setLate(false);
    void Promise.allSettled(failed.map((read) => read.retry())).then(() =>
      setRun((current) => (current === pressed ? null : current)),
    );
  });
  return {
    open,
    known: reads.every((read) => read.decorates || read.state === "ready"),
    late,
    failed: failed.map((read) => read.name).join(", "),
    retrying: run !== null,
    retry,
  };
}
