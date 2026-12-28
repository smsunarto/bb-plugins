import { useEffect, useMemo, useState } from "react";
import {
  useRealtimeConnectionState,
  useSdk,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { unreadAncestorIds, type LineageLookup, type LineageThread } from "../lib/lineage";

/** bb's most `threadIds` per `threads.list` call. */
const MAX_IDS = 200;
const READ_TIMEOUT_MS = 10_000;
const FIRST_RETRY_MS = 1_000;
/** Reads of one set of parents before waiting for a reconnect or another set. */
const MAX_ATTEMPTS = 5;

const NONE_READ: ReadonlyMap<string, LineageThread | null> = new Map();

/**
 * Looks threads up by id across `roster`, bb's whole list as the sidebar has
 * it, and reads from bb the ancestors of settled `threads` that the roster
 * lacks: parents archived past the loaded pages, or hidden.
 *
 * Most families are in the roster and cost no read. A read answers one level
 * for every settled thread at once, and an id bb does not know is remembered
 * as gone, so the reads end with the longest family. Until an answer lands,
 * or when none does, the lookup says "not read" and the thread stays listed.
 */
export function useSettledLineage(
  threads: readonly PluginSidebarThread[],
  roster: readonly PluginSidebarThread[],
): LineageLookup {
  const sdk = useSdk();
  const connection = useRealtimeConnectionState();
  const [read, setRead] = useState(NONE_READ);
  const lookup = useMemo<LineageLookup>(() => {
    const listed = new Map(roster.map((thread) => [thread.id, thread]));
    return (threadId) => listed.get(threadId) ?? read.get(threadId);
  }, [roster, read]);
  // Joined, so a roster update that leaves the same parents unread keeps the
  // read under way.
  const unread = useMemo(
    () =>
      unreadAncestorIds(
        threads.filter((thread) => thread.isArchived),
        lookup,
      )
        .slice(0, MAX_IDS)
        .join(","),
    [threads, lookup],
  );

  useEffect(() => {
    // A reconnect runs this again, with a full set of attempts.
    if (unread === "" || connection === "reconnecting") return;
    const threadIds = unread.split(",");
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const attempt = async (count: number) => {
      try {
        const found = await sdk.threads.list({
          threadIds,
          includeHidden: true,
          limit: MAX_IDS,
          signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        });
        if (stopped) return;
        setRead((current) => {
          const next = new Map(current);
          for (const id of threadIds) next.set(id, null);
          for (const thread of found) next.set(thread.id, thread);
          return next;
        });
      } catch {
        if (stopped || count >= MAX_ATTEMPTS) return;
        retry = setTimeout(() => void attempt(count + 1), FIRST_RETRY_MS * 2 ** (count - 1));
      }
    };
    void attempt(1);
    return () => {
      stopped = true;
      clearTimeout(retry);
    };
  }, [sdk, unread, connection]);

  return lookup;
}
