/** Ship on one press, as the banner and the Overview share it: the server reads the change again first. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ShipHold } from "../contract/ship.ts";
import { keepFocusIn } from "./item-controls.tsx";
import { SETTLE_MS } from "./loading.tsx";
import { plural, useCaptainMutation } from "./rpc-hooks.ts";

/** How long a refusal stays: long enough to read, and past the refresh that shows the new facts. */
const BRIEFLY_MS = 10_000;
const NOTHING: ReadonlySet<string> = new Set();
const NO_STOPS: ReadonlyMap<string, string> = new Map();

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

/** Ships changes on one press: the server reads each again and leaves out any that no longer pass. */
export function useOneClickShip(
  captainId: string,
  /** Takes the focus of a button that goes at once, as that of a change known to be ready does. */
  home: () => HTMLElement | null,
  onAnswered: (askId: string) => void,
  onFailed: (message: string) => void,
) {
  const { mutate } = useCaptainMutation("shipReady");
  /** On their way to the Captain, as each was known to be ready. */
  const [shipping, setShipping] = useState(NOTHING);
  /** Pressed before that was known, so the question stays as it is until the server has looked. */
  const [checking, setChecking] = useState(NOTHING);
  /** Why the server left one out, until its refreshed facts say so themselves. */
  const [stops, setStops] = useBriefly(NO_STOPS);
  const [said, say] = useState("");
  const send = async (askIds: readonly string[], ready: boolean) => {
    const setBusy = ready ? setShipping : setChecking;
    const asked = new Set(askIds);
    setBusy((cur) => new Set([...cur, ...askIds]));
    if (ready) keepFocusIn(home());
    else say("Checking the change…");
    try {
      const { results } = await mutate({ captainId, askIds: [...askIds] });
      const stopped = results.filter(({ state }) => state === "stopped");
      for (const { askId, state } of results) if (state !== "stopped") onAnswered(askId);
      setStops(
        (cur) =>
          new Map([
            ...[...cur].filter(([id]) => !asked.has(id)),
            ...stopped.map(({ askId, reason }) => [askId, reason ?? "Not shipped"] as const),
          ]),
      );
      const sent = results.length - stopped.length;
      say(
        [
          sent > 0 ? `${plural(sent, "change")} sent to ship` : "",
          stopped.length > 0 ? `${plural(stopped.length, "change")} not shipped` : "",
        ]
          .filter(Boolean)
          .join(", "),
      );
    } catch (error) {
      say("");
      onFailed(`Couldn’t ship: ${(error as Error).message}`);
    } finally {
      setBusy((cur) => new Set([...cur].filter((id) => !asked.has(id))));
    }
  };
  /** Those of `askIds` the server is not already asked about. */
  const idle = (askIds: Iterable<string>) =>
    [...askIds].filter((id) => !shipping.has(id) && !checking.has(id));
  return { send, shipping, checking, idle, stops, said };
}

/** What the user is told speaks against a change: what the server refused it for, until its facts do. */
export const shownHold = <Read extends ShipHold | null | undefined>(
  read: Read,
  stop: string | undefined,
): Read | ShipHold =>
  stop === undefined || stop === read?.reason ? read : { reason: stop, failed: false };

/**
 * What a press on Ship does. It is the user's own call only once what speaks against the change has
 * been on show for long enough to be read, as the press was made: `own` then answers as it is. Any
 * other press, from the keyboard too, asks the server to look first: `check`, told whether the
 * change is known to be ready. While the server looks, a press does nothing.
 */
export function useShipPress(
  how: { hold: ShipHold | null | undefined; unread: boolean; checking: boolean },
  check: (ready: boolean) => void,
  own: () => void,
): (press: { timeStamp: number }) => void {
  const { hold, unread, checking } = how;
  const reason = unread ? undefined : hold?.reason;
  const since = useRef(0);
  // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each change of these counts afresh.
  useLayoutEffect(() => void (since.current = performance.now()), [reason, checking]);
  return ({ timeStamp }) => {
    if (checking) return;
    if (reason !== undefined && timeStamp - since.current >= SETTLE_MS) own();
    else check(!unread && hold === null);
  };
}
