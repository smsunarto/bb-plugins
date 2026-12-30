import { useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_threadDisplayTitle as threadDisplayTitle,
  useRealtimeConnectionState,
  useSdk,
  type PluginBrowserBbSdk,
  type PluginSidebarThread,
  type PluginSidebarThreadsState,
} from "@get-bb/plugin-sdk/app";
import { untilDeadline } from "../lib/read-until-answered";
import { useCommittedEvent } from "./use-committed-event";

type Entries = Awaited<ReturnType<PluginBrowserBbSdk["threads"]["list"]>>;

/** Threads per read, crew and automations included. */
export const ARCHIVE_PAGE_SIZE = 50;
/** Rows the opened shelf reads for, and how many more a Show more does. */
const FIRST_ROWS = 10;
const MORE_ROWS = 25;
/** How long a burst of changes waits before the loaded threads are read again. */
const BURST_MS = 250;
/** What can take a loaded thread off the shelf, or change its row. */
const CHANGES = new Set(["archived-changed", "thread-deleted", "title-changed", "parent-changed"]);

export const NO_THREADS: readonly PluginSidebarThread[] = [];
const CLOSED: { entries: Entries; end: boolean; failed: boolean } = {
  entries: [],
  end: false,
  failed: false,
};

export interface ArchivePages {
  /** What was read, newest archive first, as the list draws threads. */
  threads: readonly PluginSidebarThread[];
  /** bb has no older thread. */
  end: boolean;
  failed: boolean;
  /** Reads the next page, unless a read is under way. */
  readMore(): void;
  /** Reads the loaded threads again, and the page a failure left out. */
  retry(): void;
}

/**
 * bb's archive for the Archived shelf, read only while the shelf is open and
 * dropped when it closes.
 *
 * These are the shelf's own reads, not more pages of `useSidebarThreads`:
 * Settled keeps that query on for as long as the sidebar lives, and bb reads
 * every page it holds again on each archive, so pages added for this shelf
 * would go on costing requests after it closed.
 */
export function useArchivePages(
  open: boolean,
  hosts: PluginSidebarThreadsState["experimental_hosts"],
): ArchivePages {
  const sdk = useSdk();
  const connected = useRealtimeConnectionState() === "connected";
  const [pages, setPages] = useState(CLOSED);
  const { entries, end, failed } = pages;
  const reading = useRef<AbortController | null>(null);

  const read = useCommittedEvent(async (offset: number, limit: number) => {
    const stop = new AbortController();
    reading.current = stop;
    try {
      const page = await untilDeadline(
        sdk.threads.list({ archived: true, limit, offset, signal: stop.signal }),
        stop,
      );
      if (reading.current !== stop) return;
      reading.current = null;
      setPages((current) => ({
        entries: offset === 0 ? page : [...current.entries, ...page],
        end: page.length < limit,
        failed: false,
      }));
    } catch {
      if (reading.current !== stop) return;
      reading.current = null;
      setPages((current) => ({ ...current, failed: true }));
    }
  });
  const stopReading = () => {
    reading.current?.abort();
    reading.current = null;
  };
  // Offsets count every thread read, so a page of crew still moves them on.
  const readMore = useCommittedEvent(() => {
    if (reading.current === null) void read(entries.length, ARCHIVE_PAGE_SIZE);
  });
  const readAgain = useCommittedEvent((more: number) => {
    stopReading();
    void read(0, Math.max(entries.length + more, ARCHIVE_PAGE_SIZE));
  });
  const retry = useCommittedEvent(() => {
    setPages((current) => ({ ...current, failed: false }));
    readAgain(ARCHIVE_PAGE_SIZE);
  });

  // A reconnect reads again: bb sent no changes while it was away.
  useEffect(() => {
    if (open && connected) readAgain(0);
  }, [open, connected, readAgain]);
  const isLoaded = useCommittedEvent((id: string | undefined) =>
    entries.some((entry) => entry.id === id),
  );
  useEffect(() => {
    if (!open) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = sdk.subscribe({
      event: "thread:changed",
      callback: ({ id, changes }) => {
        if (!isLoaded(id) || !changes.some((change) => CHANGES.has(change))) return;
        clearTimeout(timer);
        timer = setTimeout(() => readAgain(0), BURST_MS);
      },
    });
    return () => {
      unsubscribe();
      clearTimeout(timer);
      stopReading();
      setPages(CLOSED);
    };
  }, [open, sdk, isLoaded, readAgain]);

  const threads = useMemo(
    () => entries.map((entry) => archivedThread(entry, hosts)),
    [entries, hosts],
  );
  return { threads, end, failed, readMore, retry };
}

/** An archived thread as the sidebar's list would have it: at rest, and read. */
function archivedThread(
  entry: Entries[number],
  hosts: PluginSidebarThreadsState["experimental_hosts"],
): PluginSidebarThread {
  const host = hosts?.find(({ id }) => id === entry.environmentHostId);
  return {
    ...entry,
    displayTitle: threadDisplayTitle(entry),
    isArchived: true,
    isUnread: false,
    isPinned: false,
    isHidden: false,
    indicator: "none",
    indicatorLabel: null,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    host: host === undefined ? null : { ...host, experimental_icon: "" },
  } as unknown as PluginSidebarThread;
}

/**
 * bb's list with the threads only the Archived shelf has read. bb's own entry
 * for a thread wins, so one that came back, or that Settled holds, shows once.
 */
export function withArchive(
  listed: readonly PluginSidebarThread[],
  archive: readonly PluginSidebarThread[],
): readonly PluginSidebarThread[] {
  if (archive.length === 0) return listed;
  const byId = new Map(archive.map((thread) => [thread.id, thread]));
  for (const { id } of listed) byId.delete(id);
  return byId.size === 0 ? listed : [...listed, ...byId.values()];
}

export type ArchiveEndState = "loading" | "failed" | "more" | "end";

/**
 * Reads on until the open shelf has the rows it is after: most of a page can
 * be crew, which the shelf leaves out. Returns what ends the shelf.
 */
export function useArchiveFill(
  open: boolean,
  pages: ArchivePages,
  /** Families drawn. */
  shown: number,
  /** Some threads' families are still being read. */
  deciding: boolean,
): { state: ArchiveEndState; showMore(): void } {
  const [target, setTarget] = useState(FIRST_ROWS);
  const { threads, end, failed, readMore } = pages;
  const short = shown < target && !end;
  useEffect(() => {
    // `threads`: a page that adds no row still has to lead on to the next.
    if (open && short && !failed && !deciding && threads.length > 0) readMore();
  }, [open, short, failed, deciding, threads, readMore]);
  if (!open && target !== FIRST_ROWS) setTarget(FIRST_ROWS);
  return {
    state: failed ? "failed" : short || deciding ? "loading" : end ? "end" : "more",
    showMore: () => setTarget(shown + MORE_ROWS),
  };
}
