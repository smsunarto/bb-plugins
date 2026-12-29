/** Ship, as the banner and the Overview share it: what a press sends, and what came of it. */
import { useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { QueueItem } from "../contract/queue.ts";
import type { ShipHold } from "../contract/ship.ts";
import { createKeyedStore } from "./collapsed-storage.ts";
import { SurfaceLive } from "./elapsed.tsx";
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
    shipStore.update(captainId, (cur) =>
      [...cur.keys()].every((id) => here.has(`ask:${id}`))
        ? cur
        : new Map([...cur].filter(([id]) => here.has(`ask:${id}`))),
    );
  }, [captainId, items]);
  const send = async (...[askIds, ready, seen]: Parameters<SendShip>) => {
    const set = (next: (askId: string, cur: ShipState | undefined) => ShipState) =>
      shipStore.update(
        captainId,
        (cur) => new Map([...cur, ...askIds.map((id) => [id, next(id, cur.get(id))] as const)]),
      );
    set((_, cur) => ({ ...cur, step: ready ? "shipping" : "checking" }));
    if (!ready) say("Checking…");
    try {
      const { results } = await mutate({ captainId, askIds: [...askIds], ...(seen && { seen }) });
      const stops = new Map<string, ShipState>();
      for (const { askId, state, reason, ...rest } of results)
        if (state === "stopped") stops.set(askId, { stop: { reason: reason!, ...rest } });
        else {
          onAnswered?.(askId);
          if (state === "undelivered") warn(reason!);
        }
      set((id) => stops.get(id) ?? { step: "sent" });
      const sent = askIds.length - stops.size;
      say(
        [
          sent > 0 && `${plural(sent, "change")} sent to ship`,
          stops.size > 0 && `${plural(stops.size, "change")} not shipped`,
        ]
          .filter(Boolean)
          .join(", "),
      );
    } catch (error) {
      const failed = `Couldn’t ship: ${(error as Error).message}`;
      set((_, cur) => ({ stop: cur?.stop, failed }));
      say(failed);
    }
  };
  return { send, said };
}

/** What a press on Ship does: it tells the server what the user had time to read against it. */
export function useShipPress(
  stands: { hold: ShipHold | null | undefined; ready: boolean } & ShipState,
  ship: (ready: boolean, seen?: string) => void,
): (press: { timeStamp: number }) => void {
  const { hold, ready, step, failed } = stands;
  const reason = failed ? undefined : hold?.reason;
  const live = useContext(SurfaceLive);
  const since = useRef(0);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each change of these counts afresh.
  useLayoutEffect(() => void (since.current = performance.now()), [reason, live]);
  return ({ timeStamp }) => {
    if (!step) ship(ready, timeStamp - since.current < SETTLE_MS ? undefined : reason);
  };
}
