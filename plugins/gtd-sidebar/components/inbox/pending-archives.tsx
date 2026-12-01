import { useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_useThreadActions as useThreadActions,
  useSdk,
  type PluginSidebarThread,
  type PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import {
  addSettle,
  beginSettle,
  drawSettles,
  isPlanningSettle,
  landedUndos,
  listThreads,
  markLeftSettles,
  nextSettleDeadline,
  pruneSettles,
  unsettlePending,
  type PendingSettle,
} from "../../lib/optimistic-settles";
import { ARCHIVE_ACTION_KEY, toThreadActionTarget } from "../../lib/thread-action-target";

const ARCHIVE_KEYS = [ARCHIVE_ACTION_KEY];

interface ActionRequest {
  id: number;
  actionKey: string;
  thread: PluginThreadActionTarget;
}

/**
 * bb's "confirm before archiving" setting, or null until it is read. bb asks
 * only about a thread with children, and only with this on; while unknown, a
 * parent's settle waits for bb as if it might ask.
 */
function useArchiveConfirms(): boolean | null {
  const sdk = useSdk();
  const [confirms, setConfirms] = useState<boolean | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void sdk.system.config({ signal: controller.signal }).then(
      (config) => {
        const value = (config as { generalSettings?: { confirmThreadArchive?: unknown } })
          .generalSettings?.confirmThreadArchive;
        if (typeof value === "boolean") setConfirms(value);
        return undefined;
      },
      () => undefined,
    );
    return () => controller.abort();
  }, [sdk]);
  return confirms;
}

/**
 * Settles, drawn from the click, each run through bb's own Archive. bb's
 * action owns the parent confirmation, the split-pane cleanup and the Undo
 * toast; lib/optimistic-settles decides how each row draws until bb's list
 * shows the archive.
 *
 * bb drops an archive whose cascade lookup is still in flight when the next
 * one starts, so archives start one at a time: the next waits until the last
 * leaves the active list. The row is already drawn as settled, so the wait is
 * not seen.
 *
 * The registry binds an action to one thread through a hook, and a list must
 * not subscribe every row to it to settle one. So the settle whose turn it is
 * mounts a runner that reads the thread's Archive, starts it once, and
 * unmounts.
 *
 * `unsettle` is bb's unarchive; a thread a pending settle still draws is held
 * until bb's archive lands, so the two never race.
 *
 * The queue lives with the mounted list. A settle still waiting its turn when
 * the list unmounts (Settings replaces the sidebar) is dropped, and its row
 * draws as bb lists it again: active, never shown settled without an archive.
 */
export function usePendingSettles(
  threads: readonly PluginSidebarThread[],
  unsettle: (threadId: string) => void,
) {
  const confirms = useArchiveConfirms();
  const [stored, setSettles] = useState<readonly PendingSettle[]>([]);
  // Rendered phases read this clock. It steps on each settle event and at
  // each deadline, so no phase waits on an unrelated render.
  const [now, setNow] = useState(() => Date.now());
  const listing = useMemo(() => listThreads(threads), [threads]);
  // A root leaving the active list is recorded in the render that sees it, so
  // its return (bb's Undo, a rollback) ends the settle instead of masking it.
  const settles = markLeftSettles(stored, listing);
  if (settles !== stored) setSettles(settles);
  // Ended settles draw nothing, so they are dropped at the next settle event
  // rather than from an effect.
  const live = useCommittedEvent((current: readonly PendingSettle[], at: number) =>
    pruneSettles(current, listing, at),
  );

  useEffect(() => {
    const deadline = nextSettleDeadline(settles, now);
    if (deadline === null) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [settles, now]);

  // An un-settle held for bb's archive is sent once the archive lands, once.
  const sentUndos = useRef(new Set<string>());
  useEffect(() => {
    for (const threadId of landedUndos(settles, listing)) {
      if (sentUndos.current.has(threadId)) continue;
      sentUndos.current.add(threadId);
      unsettle(threadId);
    }
  }, [listing, settles, unsettle]);

  const settle = useCommittedEvent((threadId: string) => {
    const at = Date.now();
    const entry = beginSettle(threads, threadId, at, confirms);
    if (entry === null) return;
    setNow(at);
    // A second settle of a thread already settling, from the palette or the
    // header, is the same settle, unless bb never took the first.
    setSettles((current) => addSettle(live(current, at), entry, listing, at));
  });
  const restore = useCommittedEvent((threadId: string) => {
    const at = Date.now();
    const next = unsettlePending(live(settles, at), threadId);
    if (next === null) {
      unsettle(threadId);
      return;
    }
    sentUndos.current.delete(threadId);
    setNow(at);
    setSettles(next);
  });
  const started = useCommittedEvent((rootId: string, archiving: boolean) => {
    const at = Date.now();
    setNow(at);
    setSettles((current) =>
      live(current, at).flatMap((entry) => {
        if (entry.rootId !== rootId) return [entry];
        return archiving ? [{ ...entry, startedAt: at }] : [];
      }),
    );
  });

  const drawn = useMemo(
    () => drawSettles(threads, listing, settles, now),
    [threads, listing, settles, now],
  );
  // workaround:gtd-sidebar/archive-plan-abort (manual removal; see workarounds.json)
  const planning = settles.some((entry) => isPlanningSettle(entry, listing, now));
  const next = planning ? undefined : settles.find((entry) => entry.startedAt === null);
  const root = next?.snapshots.get(next.rootId);
  const runner =
    root === undefined ? null : (
      <ArchiveRunner
        key={root.id}
        thread={toThreadActionTarget(root)}
        threadId={root.id}
        onStarted={started}
      />
    );
  return { threads: drawn, settle, unsettle: restore, runner };
}

function ArchiveRunner({
  thread,
  threadId,
  onStarted,
}: {
  thread: PluginThreadActionTarget;
  threadId: string;
  onStarted: (threadId: string, archiving: boolean) => void;
}) {
  const [entry] = useThreadActions(thread, { keys: ARCHIVE_KEYS });
  const started = useRef(false);
  useEffect(() => {
    // Once per settle: a strict-mode remount keeps the ref.
    if (started.current) return;
    started.current = true;
    // bb's action owns everything after the start, its confirmation
    // included, and resolves before its archive does, so the runner leaves
    // as soon as the action is running.
    const archiving = entry !== undefined && entry.action.disabled !== true;
    if (archiving) void entry.action.run();
    onStarted(threadId, archiving);
  }, [entry, onStarted, threadId]);
  return null;
}

/**
 * Runs a single action from bb's thread-action registry (Pin/Unpin,
 * Mark read/unread) for a thread outside an open row menu, such as a hover
 * button, swipe gesture, or the command palette. bb's action owns confirmation,
 * split-pane cleanup, optimistic cache writes, and the Undo toast.
 *
 * The registry binds an action to one thread through a hook, and a list must
 * not subscribe every row to it just to act on one. Each request therefore
 * mounts a transient runner that reads the requested action key, starts it
 * once, and unmounts.
 */
export function usePendingThreadActions() {
  const [requests, setRequests] = useState<readonly ActionRequest[]>([]);
  const nextId = useRef(0);
  const runAction = useCommittedEvent((thread: PluginThreadActionTarget, actionKey: string) => {
    const id = ++nextId.current;
    setRequests((current) => [...current, { id, actionKey, thread }]);
  });
  const finish = useCommittedEvent((id: number) => {
    setRequests((current) => current.filter((request) => request.id !== id));
  });
  const runners = requests.map((request) => (
    <ThreadActionRunner key={request.id} request={request} onDone={finish} />
  ));
  return { runAction, runners };
}

function ThreadActionRunner({
  request,
  onDone,
}: {
  request: ActionRequest;
  onDone: (id: number) => void;
}) {
  const keys = useMemo(() => [request.actionKey], [request.actionKey]);
  const [entry] = useThreadActions(request.thread, { keys });
  const started = useRef(false);
  useEffect(() => {
    // Once per request: a strict-mode remount keeps the ref.
    if (started.current) return;
    started.current = true;
    // bb's action owns everything after the start, its confirmation and Undo
    // toast included, so the runner leaves as soon as the action is running.
    if (entry !== undefined && entry.action.disabled !== true) void entry.action.run();
    onDone(request.id);
  }, [entry, onDone, request.id]);
  return null;
}
