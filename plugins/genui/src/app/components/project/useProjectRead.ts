// One read of BB's state for a project component: what it shows while the
// checkout is being created, when a read fails, and while things move.
import { useRealtimeConnectionState } from "@get-bb/plugin-sdk/app";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { ProjectFailure } from "../../../core/components/project/project";
import { useLastGood, useRead, useWrite, type Answer, type Input, type Method } from "../../reads";
import { answerSignature, pollDelay, retryable, settingUpDelay } from "./project-logic";

type ProjectMethod = Extract<Method, `project_${string}`>;

export type Query<T> =
  /** `settingUp`: BB is still creating the checkout to read, and is asked again until it is there. */
  | { readonly status: "loading"; readonly settingUp: boolean }
  | { readonly status: "ready"; readonly answer: T; readonly refreshing: boolean };

const isPending = (answer: { readonly ok: boolean }) => retryable(answer)?.reason === "pending";

/** Asks again after `delay(unchanged)`, `unchanged` being how many answers in a row were as the newest (`signature`). Null: not at all. */
function usePolling(
  signature: string | null,
  watched: boolean,
  delay: (unchanged: number) => number,
  ask: () => Promise<void>,
) {
  const [asked, setAsked] = useState({ started: 0, ended: 0 });
  const changed = useRef({ signature, at: 0 });
  useEffect(() => {
    if (changed.current.signature !== signature) changed.current = { signature, at: asked.started };
    if (signature === null || !watched || asked.started !== asked.ended) return;
    const timer = setTimeout(
      () => {
        setAsked(({ started, ended }) => ({ started: started + 1, ended }));
        void ask().then(() => setAsked(({ started }) => ({ started, ended: started })));
      },
      delay(asked.started - changed.current.at),
    );
    return () => clearTimeout(timer);
  }, [signature, watched, asked, delay, ask]);
}

/**
 * A later read that fails keeps what is shown; a failure is shown only while
 * nothing is being read, and `retry` asks again after it. While `live(answer)`
 * holds, or BB is still creating the checkout, the read repeats with backoff.
 * Nothing repeats off screen (`visible`) or while the page has lost BB, which
 * has every read asked again once it is back.
 */
export function useProjectRead<M extends ProjectMethod>(
  method: M,
  input: Input<M>,
  {
    visible,
    live,
    replace,
  }: {
    visible: boolean;
    live?: (answer: Answer<M>) => boolean;
    /** The input that has the server replace the copy it keeps, for a read answered from one. */
    replace?: Input<M>;
  },
): { query: Query<Answer<M>>; refresh: () => Promise<void>; retry: () => void } {
  const read = useRead(method, input);
  const { refetch, isFetching, error } = read;
  const newest: Answer<M> | undefined = read.data;
  const answer = useLastGood(
    `${method} ${JSON.stringify(input)}`,
    newest,
    (next: Answer<M>) => retryable(next) === null,
  );
  const pending = newest !== undefined && isPending(newest);
  /** Why the newest read gave nothing to show. */
  const trouble =
    error !== null ? error.message : newest === undefined ? null : retryable(newest)?.message;

  // A checkout's read that failed meanwhile is shown with its Retry, which asks again.
  const moving = pending ? error === null : answer !== undefined && live?.(answer) === true;
  const signature = useMemo(
    () => (moving && newest !== undefined ? answerSignature(newest) : null),
    [moving, newest],
  );
  const connected = useRealtimeConnectionState() === "connected";
  usePolling(signature, visible && connected, pending ? settingUpDelay : pollDelay, refetch);

  const send = useWrite(method);
  const [refresh, setRefresh] = useState<"idle" | "asking" | "asked">("idle");
  const start = async () => {
    setRefresh("asking");
    if (replace !== undefined) {
      const failure = await send(replace).then(
        (next) => (next.ok ? null : (next as ProjectFailure).message),
        (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
      );
      if (failure !== null && answer?.ok) {
        toast.error(failure);
        setRefresh("idle");
        return;
      }
    }
    await refetch();
    setRefresh("asked");
  };
  // Rendered once the refresh is in, so `trouble` is what it met.
  const failedRefresh = refresh === "asked" && answer?.ok ? trouble : null;
  useEffect(() => {
    if (refresh !== "asked") return;
    if (typeof failedRefresh === "string") toast.error(failedRefresh);
    // oxlint-disable-next-line react/set-state-in-effect -- the refresh ends once what it met was told
    setRefresh("idle");
  }, [refresh, failedRefresh]);

  // An answer stays through a later read's error, unless it only said to ask again.
  const shown =
    error !== null && (answer === undefined || isPending(answer))
      ? ({ ok: false, reason: "unavailable", message: error.message } as Answer<M>)
      : answer;
  const settingUp = shown !== undefined && isPending(shown);
  const query: Query<Answer<M>> =
    shown === undefined || settingUp || (isFetching && retryable(shown) !== null)
      ? { status: "loading", settingUp }
      : { status: "ready", answer: shown, refreshing: refresh !== "idle" };
  return { query, refresh: start, retry: () => void refetch() };
}
