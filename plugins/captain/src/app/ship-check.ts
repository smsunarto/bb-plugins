/** Ship, as the banner and the Overview share it: what a press does, and what came of it. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { SHIP_ANSWER, type ShipHold } from "../contract/ship.ts";
import { createKeyedStore } from "./collapsed-storage.ts";
import { keepFocusIn, SETTLE_MS, startOf } from "./loading.tsx";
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

/** Why a press did not ship; `looked` if the server read the change, and so found it in the change. */
export type Refusal = { reason: string; looked: boolean };
/**
 * `ready` and `check` have the server read the change first, where `ready` is known to pass. The
 * question then goes at once, and else stays as it is meanwhile. `own` is the user's own call.
 */
export type ShipHow = "ready" | "check" | "own";
export type ShipState = { step?: "checking" | "shipping" | "sent"; refusal?: Refusal | undefined };

/**
 * What came of Ship on each question of a Captain, by ask id. The banner and the Overview show the
 * same, and a refusal stays until the server has answered the next press.
 */
export const shipStore = createKeyedStore<ReadonlyMap<string, ShipState>>(new Map());

/** Ships changes on one press. */
export function useOneClickShip(
  captainId: string,
  /** Takes the focus of a button that goes. */
  home: () => HTMLElement | null,
  /** Tells that an answer the server holds did not reach the Captain. */
  warn: (message: string) => void,
  onAnswered?: (askId: string) => void,
) {
  const ready = useCaptainMutation("shipReady");
  const resolve = useCaptainMutation("resolveAsk");
  const ships = shipStore.use(captainId);
  const [said, say] = useState("");
  const send = async (askIds: readonly string[], how: ShipHow) => {
    const set = (next: (askId: string) => ShipState) =>
      shipStore.update(
        captainId,
        (cur) => new Map([...cur, ...askIds.map((id) => [id, next(id)] as const)]),
      );
    const step = how === "check" ? "checking" : "shipping";
    set((id) => ({ step, refusal: ships.get(id)?.refusal }));
    if (how === "check") say("Checking the change…");
    else keepFocusIn(home());
    const ask = async () => {
      if (how !== "own") return (await ready.mutate({ captainId, askIds: [...askIds] })).results;
      const askId = askIds[0]!;
      const { state, warnings } = await resolve.mutate({ askId, answer: SHIP_ANSWER });
      return [{ askId, state, reason: warnings.join("; ") }];
    };
    try {
      const results = await ask();
      const stops = new Map(
        results.filter(({ state }) => state === "stopped").map((each) => [each.askId, each.reason]),
      );
      const sent = askIds.length - stops.size;
      if (sent > 0) keepFocusIn(home());
      for (const { askId, state, reason } of results) {
        if (!stops.has(askId)) onAnswered?.(askId);
        if (state === "undelivered" && reason) warn(reason);
      }
      set((id) =>
        stops.has(id)
          ? { refusal: { reason: stops.get(id) ?? "Not shipped", looked: true } }
          : { step: "sent" },
      );
      say(
        [
          sent > 0 && `${plural(sent, "change")} sent to ship`,
          stops.size > 0 && `${plural(stops.size, "change")} not shipped`,
        ]
          .filter(Boolean)
          .join(", "),
      );
    } catch (error) {
      const reason = `Couldn’t ship: ${(error as Error).message}`;
      set(() => ({ refusal: { reason, looked: false } }));
      say(reason);
    }
  };
  return { send, ships, said };
}

/**
 * What a press on Ship does. It is the user's own call only once what speaks against the change has
 * been on show for long enough to be read, as the press began. Any other press, from the keyboard
 * too, has the server look first. While it looks, a press does nothing.
 */
export function useShipPress(
  stands: { hold: ShipHold | null | undefined; unread: boolean; ready: boolean } & ShipState,
  ship: (how: ShipHow) => void,
): (press: { timeStamp: number }) => void {
  const { hold, unread, ready, refusal, step } = stands;
  const read = unread ? undefined : hold?.reason;
  const reason = refusal ? refusal.looked && refusal.reason : read;
  const since = useRef(0);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each change of these counts afresh.
  useLayoutEffect(() => void (since.current = performance.now()), [reason, step]);
  return (press) => {
    if (step) return;
    if (reason && startOf(press) - since.current >= SETTLE_MS) ship("own");
    else ship(ready ? "ready" : "check");
  };
}
