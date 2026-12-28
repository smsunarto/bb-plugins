/**
 * What Captain's pages and dialogs share while a value is read for the first time: the words a
 * screen reader hears once for the whole surface, and the rule that a later reload keeps what shows.
 * The banner above the message box is not one of them: it draws nothing until it has content.
 */
import { useEffect, useState } from "react";
import { NO_INPUT } from "./collapsed-storage.ts";
import { useCaptainQuery } from "./rpc-hooks.ts";

/**
 * Says `label` once while a surface first loads. One for each surface, however many placeholders it
 * draws. The words go in after the live region is on the page, as one that arrives filled is not
 * always read out.
 */
export function LoadingStatus({ busy, label }: { busy: boolean; label: string }) {
  const [said, say] = useState("");
  // oxlint-disable-next-line react/set-state-in-effect -- the region must be there before its words
  useEffect(() => say(busy ? label : ""), [busy, label]);
  return (
    <output className="sr-only" data-captain-loading-status="">
      {said}
    </output>
  );
}

/** While an answer says its server still loads the rest, reads it again every 2 s, on a page that shows. */
export function useReadAgain(
  read: { isFetching: boolean; refetch: () => Promise<void> },
  loading: boolean,
): void {
  const { isFetching, refetch } = read;
  const waiting = loading && !isFetching;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      if (!document.hidden) void refetch();
    }, 2_000);
    return () => clearInterval(timer);
  }, [waiting, refetch]);
}

/**
 * The newest answer that was not marked `loading`, so a server that starts again and has to load
 * its tasks anew does not empty a list on screen. Before there is one, the answer as it is.
 */
export function useLastLoaded<T extends { loading?: true | undefined }>(
  data: T | undefined,
  id: string,
): T | undefined {
  const [kept, keep] = useState<{ id: string; data: T } | null>(null);
  const settled = data !== undefined && !data.loading;
  if (settled && (kept?.data !== data || kept.id !== id)) keep({ id, data });
  return data?.loading && kept?.id === id ? kept.data : data;
}

/** A first read tried again after it failed is loading again: its old error does not show meanwhile. */
export const firstRead = <T extends { data?: unknown; error: unknown; isFetching: boolean }>(
  read: T,
): T => (read.data === undefined && read.isFetching ? { ...read, error: null } : read);

/**
 * Hides a read's error until the Captain list is read. A tab that bb kept open may be of a Captain
 * since archived, which refuses every read: bb takes the tab away once the list says so.
 */
export function useSettled(visible: boolean) {
  const captains = useCaptainQuery("captains", NO_INPUT, visible);
  const unsure = captains.data === undefined && captains.error === null;
  return <T extends { data?: unknown; error: unknown; isFetching: boolean }>(read: T): T =>
    unsure ? { ...read, error: null } : firstRead(read);
}
