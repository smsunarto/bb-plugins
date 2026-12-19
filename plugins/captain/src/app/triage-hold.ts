import { useEffect, useRef, useState } from "react";
import { DISMISS_UNDO_MS } from "../contract/queue.ts";

type Hold = { started: number; key: string; label: string; timer: number; send: () => void };
/** Each answer owns its full undo window, even across rapid consecutive swipes. */
export function useAnswerHolds(lastDismissal = 0) {
  const pending = useRef(new Map<string, Hold>());
  const [holds, setHolds] = useState<Hold[]>([]);
  useEffect(() => {
    const entries = pending.current;
    const flush = () => {
      for (const entry of entries.values()) entry.send();
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, []);
  function remove(key: string) {
    const entry = pending.current.get(key);
    if (!entry) return false;
    window.clearTimeout(entry.timer);
    pending.current.delete(key);
    setHolds([...pending.current.values()]);
    return true;
  }
  function hold(key: string, label: string, commit: () => void) {
    if (pending.current.has(key)) return;
    const send = () => {
      if (remove(key)) commit();
    };
    pending.current.set(key, {
      started: performance.now(),
      key,
      label,
      send,
      timer: window.setTimeout(send, DISMISS_UNDO_MS),
    });
    setHolds([...pending.current.values()]);
  }
  const latest = holds.at(-1);
  return {
    hold,
    holds,
    latest: latest && latest.started >= lastDismissal ? latest : undefined,
    cancel: remove,
  };
}
