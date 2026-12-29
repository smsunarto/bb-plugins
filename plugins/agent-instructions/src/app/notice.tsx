import { experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";
import { Button } from "@bb-plugins/ui/button";
import { useSyncExternalStore } from "react";
import { failureText } from "../shared/block.ts";
import { Banner, TOUCH } from "./page.tsx";

/**
 * Why something started from the title bar did not happen, shown at the top of its page, or of
 * whichever page is open when `page` is null.
 */
let notice: { page: string | null; text: string } | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export function setNotice(next: typeof notice): void {
  notice = next;
  for (const listener of listeners) listener();
}

/** Runs a change from the title bar: `done` after it is stored, a notice when it is not. */
export function attempt<T>(
  page: string,
  work: Promise<T>,
  refused: (result: T) => string | null,
  done?: () => void,
): void {
  const run = async () => {
    try {
      const text = refused(await work);
      if (text === null) done?.();
      else setNotice({ page, text });
    } catch (error) {
      setNotice({ page, text: failureText(error) });
    }
  };
  setNotice(null);
  void run();
}

export function Notice({ page }: { page: string }) {
  const shown = useSyncExternalStore(subscribe, () => notice);
  if (shown === null || (shown.page !== null && shown.page !== page)) return null;
  return (
    <div className="px-5 pt-3 max-md:px-4">
      <Banner
        tone="error"
        actions={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Dismiss"
            className={TOUCH}
            onClick={() => setNotice(null)}
          >
            <Icon name="X" className="size-3.5" aria-hidden />
          </Button>
        }
      >
        <p className="min-w-0 break-words">{shown.text}</p>
      </Banner>
    </div>
  );
}
