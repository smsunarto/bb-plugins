/** Ship, as the banner and the Overview share it: what a press sends, and what came of it. */
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AskItem } from "../contract/queue.ts";
import type { ShipHold } from "../contract/ship.ts";
import { usePageVisible } from "./banner-actions.tsx";
import { createKeyedStore } from "./collapsed-storage.ts";
import { SurfaceLive } from "./elapsed.tsx";
import { SETTLE_MS } from "./loading.tsx";
import { useCaptainMutation } from "./rpc-hooks.ts";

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

type ShipStop = ShipHold & { at: number };
export type ShipState = {
  /** `shipping` is known to pass: the question goes at once. `checking` stays until it is read. */
  step?: "checking" | "shipping" | "sent";
  /** Why the server did not ship it. */
  stop?: ShipStop;
  /** Why the last press has no answer from the server. */
  failed?: string;
};

/** What came of Ship on each question of a Captain, by ask id, for the banner and the Overview. */
export const shipStore = createKeyedStore<ReadonlyMap<string, ShipState>>(new Map());

/** Sends Ship: `ready` when all are known to pass, else with what the user had read against it. */
export type SendShip = (askIds: string[], ready: boolean, seen?: string) => void;

/** Ships changes on one press. The server reads each again, and alone decides. */
export function useOneClickShip(
  captainId: string,
  /** Tells that an answer the server holds did not reach the Captain, until the next press. */
  warn: (message: string | null) => void,
  onAnswered?: (askId: string) => void,
) {
  const { mutate } = useCaptainMutation("shipReady");
  const [said, say] = useState("");
  const send = async (...[askIds, ready, seen]: Parameters<SendShip>) => {
    const set = (next: (askId: string, cur?: ShipState) => ShipState) =>
      shipStore.update(
        captainId,
        (cur) => new Map([...cur, ...askIds.map((id) => [id, next(id, cur.get(id))] as const)]),
      );
    set((_, cur) => ({ ...cur, step: ready ? "shipping" : "checking" }));
    say("Checking…");
    warn(null);
    try {
      const { results } = await mutate({ captainId, askIds, ...(seen && { seen }) });
      const stops = new Map<string, ShipState>();
      for (const result of results)
        if (result.state === "stopped") stops.set(result.askId, { stop: result as ShipStop });
        else {
          onAnswered?.(result.askId);
          if (result.state === "undelivered") warn(result.reason);
        }
      set((id) => stops.get(id) ?? { step: "sent" });
      say(`${askIds.length - stops.size} of ${askIds.length} sent to ship`);
    } catch (error) {
      const failed = `Couldn’t ship: ${(error as Error).message}`;
      set((_, cur) => ({ stop: cur?.stop, failed }));
      say(failed);
    }
  };
  return { send, said };
}

type ShipStands = Pick<ShipState, "step" | "failed"> & {
  ask: AskItem | null;
  hold: ShipHold | null | undefined;
  ready: boolean;
};

/** Whether it can be read: not out of a list's view, nor under the answers that stick to its end. */
function isInFront(node: Element) {
  const { x, y, height } = node.getBoundingClientRect();
  return node.contains(document.elementFromPoint(x + 1, y + height / 2));
}

/**
 * What a press on Ship does: it tells the server what the user had time to read against the change.
 * `readRef` goes on what says that reason, which a refusal brings into view.
 */
export function useShipPress(
  { ask, hold, ready, step, failed }: ShipStands,
  ship: SendShip | undefined,
) {
  const reason = failed ?? hold?.reason;
  const live = useContext(SurfaceLive);
  const visible = usePageVisible() && live;
  const says = useRef<HTMLElement>(null);
  /** Since when the reason shows. */
  const since = useRef(Infinity);
  /** What was brought into view after a refusal: Ship may be far from it. */
  const brought = useRef<unknown>(null);
  const pressed = useRef(false);
  const readRef = useCallback(
    (node: HTMLElement | null) => {
      if (!node || !visible) return;
      says.current = node;
      since.current = performance.now();
      // It has no width in a folded row or a hidden pane, and is new as it shows again.
      let width = 0;
      const observer = new ResizeObserver(([entry]) => {
        if (width === 0) since.current = performance.now();
        width = entry!.contentRect.width;
      });
      observer.observe(node);
      return () => observer.disconnect();
    },
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- each reason counts afresh.
    [reason, visible],
  );
  useLayoutEffect(() => {
    const node = says.current;
    if (step || !pressed.current || !node) return;
    pressed.current = false;
    if (!isInFront(node)) node.scrollIntoView({ block: "center" });
    if (isInFront(node)) brought.current = hold;
  }, [step, hold]);
  const press = ({ timeStamp }: { timeStamp: number }) => {
    if (step) return;
    pressed.current = true;
    const read =
      reason &&
      !failed &&
      timeStamp - since.current >= SETTLE_MS &&
      (brought.current === hold || isInFront(says.current!));
    ship?.([ask!.id], ready, read ? reason : undefined);
  };
  return { press, readRef };
}
