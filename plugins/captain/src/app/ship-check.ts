/** Ship, as the banner and the Overview share it: what a press sends, and what came of it. */
import { useCallback, useEffect, useRef, useState } from "react";
import type { QueueItem } from "../contract/queue.ts";
import type { ShipHold } from "../contract/ship.ts";
import { usePageVisible } from "./banner-actions.tsx";
import { createKeyedStore } from "./collapsed-storage.ts";
import { SETTLE_MS } from "./loading.tsx";
import { plural, useCaptainMutation } from "./rpc-hooks.ts";

/** How long the banner says what became of an answer whose row may be gone. */
const BRIEFLY_MS = 10_000;

/** A value that goes back to `rest` after a while. */
export function useBriefly<T>(rest: T) {
  const state = useState(rest);
  const [value, setValue] = state;
  useEffect(() => {
    if (Object.is(value, rest)) return;
    const timer = setTimeout(() => setValue(rest), BRIEFLY_MS);
    return () => clearTimeout(timer);
  }, [value, rest, setValue]);
  return state;
}

/** How much of a reason is on screen for it to be read. */
const HALF = 0.5;

export type ShipState = {
  /** `shipping` is known to pass: the question goes at once. `checking` stays until it is read. */
  step?: "checking" | "shipping" | "sent";
  /** Why the server did not ship it. */
  stop?: ShipHold & { at: number };
  /** Why the last press has no answer from the server. */
  failed?: string;
};

/** What came of Ship on each question of a Captain, by ask id, for the banner and the Overview. */
export const shipStore = createKeyedStore<ReadonlyMap<string, ShipState>>(new Map());

/** Sends Ship: `ready` when all are known to pass, else with what the user had read against it. */
export type SendShip = (askIds: readonly string[], ready: boolean, seen?: string) => void;

/** Ships changes on one press. The server reads each again, and alone decides. */
export function useOneClickShip(
  captainId: string,
  /** All that wait for the user: what is kept of other questions is dropped. */
  items: readonly QueueItem[],
  /** Tells that an answer the server holds did not reach the Captain. */
  warn: (message: string) => void,
  onAnswered?: (askId: string) => void,
) {
  const { mutate } = useCaptainMutation("shipReady");
  const [said, say] = useState("");
  useEffect(() => {
    const here = new Set(items.map(({ key }) => key));
    shipStore.update(captainId, (cur) => {
      const kept = [...cur].filter(([id]) => here.has(`ask:${id}`));
      return kept.length === cur.size ? cur : new Map(kept);
    });
  }, [captainId, items]);
  const send = async (...[askIds, ready, seen]: Parameters<SendShip>) => {
    const set = (next: (askId: string, cur?: ShipState) => ShipState, ids = askIds) =>
      shipStore.update(
        captainId,
        (cur) => new Map([...cur, ...ids.map((id) => [id, next(id, cur.get(id))] as const)]),
      );
    /** Those of them that still wait: an answer can come once its question is gone. */
    const here = () => askIds.filter((id) => shipStore.get(captainId).has(id));
    set((_, cur) => ({ ...cur, step: ready ? "shipping" : "checking" }));
    say("Checking…");
    try {
      const { results } = await mutate({ captainId, askIds: [...askIds], ...(seen && { seen }) });
      const stops = new Map<string, ShipState>();
      for (const { askId, state, reason, ...rest } of results)
        if (state === "stopped") stops.set(askId, { stop: { reason: reason!, ...rest } });
        else {
          onAnswered?.(askId);
          if (state === "undelivered") warn(reason!);
        }
      set((id) => stops.get(id) ?? { step: "sent" }, here());
      say(`${askIds.length - stops.size} of ${plural(askIds.length, "change")} sent to ship`);
    } catch (error) {
      const failed = `Couldn’t ship: ${(error as Error).message}`;
      set((_, cur) => ({ stop: cur?.stop, failed }), here());
      say(failed);
    }
  };
  return { send, said };
}

/**
 * What a press on Ship does: it tells the server what the user had time to read against the change.
 * `readRef` goes on what says that reason: only while it is on screen is it read.
 */
export function useShipPress(
  { hold, ready, step, failed }: { hold: ShipHold | null | undefined; ready: boolean } & ShipState,
  ship: (ready: boolean, seen?: string) => void,
) {
  const reason = failed ? undefined : hold?.reason;
  const visible = usePageVisible();
  const since = useRef(Infinity);
  const readRef = useCallback(
    (says: HTMLElement | null) => {
      if (!says || !reason || !visible) return;
      const observer = new IntersectionObserver(
        (entries) => {
          since.current = entries.at(-1)!.intersectionRatio < HALF ? Infinity : performance.now();
        },
        { threshold: HALF },
      );
      observer.observe(says);
      return () => {
        observer.disconnect();
        since.current = Infinity;
      };
    },
    [reason, visible],
  );
  const press = ({ timeStamp }: { timeStamp: number }) => {
    if (!step) ship(ready, timeStamp - since.current < SETTLE_MS ? undefined : reason);
  };
  return { press, readRef };
}
