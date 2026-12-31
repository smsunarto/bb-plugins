import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { BbSwitchMissing } from "../bb/model-picker-switch";
import { shared } from "../window";

/** How long after a press to read the value again, past a failed thread update's rollback. */
const RECHECK_AFTER_MS = 2500;
/** After a click on the panel cuts a read short, wait this long before reading again, once. */
const RETRY_AFTER_MS = 1000;

type Driver = typeof import("../bb/model-picker-driver");

function isAbort(error: unknown) {
  return error instanceof DOMException && error.name === "AbortError";
}

/** Runs BB's picker. `hold` keeps it mounted meanwhile, even if the panel closes. */
async function drive(hold: (change: 1 | -1) => void, act: (driver: Driver) => Promise<boolean>) {
  const driver = await import("../bb/model-picker-driver");
  hold(1);
  try {
    return await act(driver);
  } finally {
    hold(-1);
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * Daybreak's value, read from BB's picker the first time the panel opens for this composer and
 * model, and flipped through it. `label` is null when the model has no such switch.
 */
export function useAgentSwitch(
  label: string | null,
  open: boolean,
  props: { switchKey: string; error: string | null; onError(message: string | null): void },
) {
  const { agentSwitches } = shared;
  const key = `${props.switchKey}|${label ?? ""}`;
  const known = useSyncExternalStore(agentSwitches.subscribe, () => agentSwitches.get(key));
  const [pending, setPending] = useState(false);
  /** Whether the read of this opening failed. */
  const [failed, setFailed] = useState(false);
  const [host, setHost] = useState<HTMLElement | null>(null);
  // A drive in flight keeps BB's picker mounted until it has closed it.
  const [driving, setDriving] = useState(0);
  // Raised to read again, such as once BB may have rolled a failed update back.
  const [recheck, setRecheck] = useState(0);
  const [look, setLook] = useState({ key, open });
  if (look.key !== key || look.open !== open) {
    setLook({ key, open });
    setFailed(false);
  }
  // The message a failed read raised, until the panel moves on from that read.
  const readError = useRef<string | null>(null);
  const press = useRef<AbortController | null>(null);
  // One retry per opening, so Escape, which closes BB's picker first, does not reopen it.
  const retried = useRef(false);

  // Another message may have replaced the read's since, and is not this one's to take down.
  const clearReadError = () => {
    if (readError.current !== null && readError.current === props.error) props.onError(null);
    readError.current = null;
  };
  const endRead = useEffectEvent(clearReadError);
  const reportReadError = useEffectEvent((error: unknown) => {
    readError.current = messageOf(error);
    props.onError(readError.current);
  });
  const readAgain = () => {
    setFailed(false);
    setRecheck((count) => count + 1);
  };
  const readLater = useEffectEvent((ms: number) => window.setTimeout(readAgain, ms));

  const hold = useCallback((change: 1 | -1) => setDriving((count) => count + change), []);

  // Read when the panel opens on a value that is not fresh; closing the panel stops the read.
  useEffect(() => {
    if (!open || !label || !host || agentSwitches.isFresh(key)) return;
    const controller = new AbortController();
    const { signal } = controller;
    let retry: number | undefined;
    drive(hold, (driver) => driver.readBbSwitch(host, label, signal)).then(
      (on) => {
        agentSwitches.set(key, on, true);
        endRead();
      },
      (error: unknown) => {
        if (error instanceof BbSwitchMissing) return agentSwitches.set(key, "missing", true);
        if (signal.aborted) return;
        // A click on the panel closed BB's picker mid-read; try again once the user pauses.
        if (isAbort(error) && !retried.current) {
          retried.current = true;
          retry = readLater(RETRY_AFTER_MS);
          return;
        }
        setFailed(true);
        if (!isAbort(error)) reportReadError(error);
      },
    );
    return () => {
      window.clearTimeout(retry);
      controller.abort(new DOMException("The panel closed.", "AbortError"));
    };
  }, [agentSwitches, hold, open, label, host, key, recheck]);

  // A press belongs to one opening of the panel for one composer and model. Its result is unknown
  // once any of them changes.
  useEffect(() => {
    retried.current = false;
    if (!open) endRead();
    return () => press.current?.abort(new DOMException("The panel closed.", "AbortError"));
  }, [open]);
  useEffect(() => {
    endRead();
    return () => press.current?.abort(new DOMException("The model changed.", "AbortError"));
  }, [key]);

  const toggle = () => {
    if (!label || !host || pending) return;
    const controller = new AbortController();
    press.current = controller;
    setPending(true);
    drive(hold, (driver) => driver.toggleBbSwitch(host, label, controller.signal))
      .then(
        (on) => {
          // A thread applies the change optimistically and rolls it back if the update fails,
          // so the value stays unconfirmed until a later read sees it hold.
          agentSwitches.set(key, on, false);
          readError.current = null;
          props.onError(null);
          window.setTimeout(readAgain, RECHECK_AFTER_MS);
        },
        (error: unknown) => {
          if (error instanceof BbSwitchMissing) return agentSwitches.set(key, "missing", true);
          // The press may or may not have landed; read again on the next look.
          const last = agentSwitches.get(key);
          if (last) agentSwitches.set(key, last.on, false);
          if (isAbort(error)) return;
          readError.current = null;
          props.onError(messageOf(error));
        },
      )
      .finally(() => {
        if (press.current === controller) press.current = null;
        setPending(false);
      });
  };

  return {
    /** Hidden where BB's picker does not offer the switch, until it is read again. */
    missing: known?.on === "missing",
    on: label && typeof known?.on === "boolean" ? known.on : null,
    failed,
    retry: () => {
      clearReadError();
      readAgain();
    },
    pending,
    mounted: (open && label !== null) || driving > 0,
    attachHost: setHost,
    toggle,
  };
}
