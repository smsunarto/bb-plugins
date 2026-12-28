import { useEffect, useMemo, useState } from "react";
import {
  useRealtimeConnectionState,
  useSdk,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { unreadAncestorIds, type LineageLookup, type LineageThread } from "../lib/lineage";
import { isOwnWork } from "../lib/settled-threads";

/** bb's most `threadIds` per `threads.list` call. */
const MAX_IDS = 200;
const READ_TIMEOUT_MS = 10_000;
const FIRST_RETRY_MS = 1_000;
/** Reads of one set of parents before waiting for a reconnect or another set. */
const MAX_ATTEMPTS = 5;

const NONE_READ: ReadonlyMap<string, LineageThread | null> = new Map();
const NONE: ReadonlySet<string> = new Set();

/**
 * Looks threads up by id across `roster`, bb's whole list as the sidebar has
 * it, and reads from bb the ancestors of settled `threads` that the roster
 * lacks: parents archived past the loaded pages, or hidden. A thread already
 * known not to be the user's own is off the shelf, so its parents stay unread.
 *
 * Most families are in the roster and cost no read. A read answers one level
 * for every settled thread at once, and an id bb does not know is remembered
 * as gone, so the reads end with the longest family. Until an answer lands the
 * thread is `undecided`, and the shelf leaves it out. When none does, the
 * lookup says "not read" and the thread stays listed.
 */
export function useSettledLineage(
  threads: readonly PluginSidebarThread[],
  roster: readonly PluginSidebarThread[],
  captainIds: ReadonlySet<string>,
  automationIds: ReadonlySet<string>,
): { lineage: LineageLookup; undecided: ReadonlySet<string> } {
  const sdk = useSdk();
  const connection = useRealtimeConnectionState();
  const [read, setRead] = useState(NONE_READ);
  const lookup = useMemo<LineageLookup>(() => {
    const listed = new Map(roster.map((thread) => [thread.id, thread]));
    return (threadId) => listed.get(threadId) ?? read.get(threadId);
  }, [roster, read]);
  const settled = useMemo(
    () =>
      threads.filter(
        (thread) => thread.isArchived && isOwnWork(thread, lookup, captainIds, automationIds),
      ),
    [threads, lookup, captainIds, automationIds],
  );
  // Joined, so a roster update that leaves the same parents unread keeps the
  // read under way.
  const unread = useMemo(
    () => unreadAncestorIds(settled, lookup).slice(0, MAX_IDS).join(","),
    [settled, lookup],
  );
  /** The parents whose reads ran out of attempts. */
  const [gaveUp, setGaveUp] = useState("");
  const undecided = useMemo(
    () =>
      unread === "" || unread === gaveUp
        ? NONE
        : new Set(
            settled
              .filter((thread) => unreadAncestorIds([thread], lookup).length > 0)
              .map((thread) => thread.id),
          ),
    [unread, gaveUp, settled, lookup],
  );

  useEffect(() => {
    // A reconnect runs this again, with a full set of attempts.
    if (unread === "" || connection !== "connected") return;
    const threadIds = unread.split(",");
    let stopped = false;
    let request: AbortController | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const attempt = async (count: number) => {
      // `AbortSignal.any` is missing on some clients.
      const current = (request = new AbortController());
      const deadline = setTimeout(() => current.abort(), READ_TIMEOUT_MS);
      try {
        const found = await sdk.threads.list({
          threadIds,
          includeHidden: true,
          limit: MAX_IDS,
          signal: current.signal,
        });
        if (stopped) return;
        setRead((known) => {
          const next = new Map(known);
          for (const id of threadIds) next.set(id, null);
          for (const { id, parentThreadId, originKind, originPluginId } of found)
            next.set(id, { id, parentThreadId, originKind, originPluginId });
          return next;
        });
      } catch {
        if (stopped) return;
        if (count >= MAX_ATTEMPTS) {
          setGaveUp(unread);
          return;
        }
        retry = setTimeout(() => void attempt(count + 1), FIRST_RETRY_MS * 2 ** (count - 1));
      } finally {
        clearTimeout(deadline);
      }
    };
    void attempt(1);
    return () => {
      stopped = true;
      request?.abort();
      clearTimeout(retry);
    };
  }, [sdk, unread, connection]);

  return useMemo(() => ({ lineage: lookup, undecided }), [lookup, undecided]);
}
