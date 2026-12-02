import { useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_useThreadActions as useThreadActions,
  useSdk,
  type PluginSidebarThread,
  type PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import {
  beginRestore,
  beginSettle,
  drawSettles,
  dueUnarchives,
  listThreads,
  pruneSettles,
  settleDrawing,
  updateSettle,
  type Listing,
  type PendingSettle,
} from "../../lib/optimistic-settles";

const NO_LISTING: Listing = new Map();

interface ActionRequest {
  id: number;
  actionKey: string;
  thread: PluginThreadActionTarget;
}

function errorMessage(error: unknown): string | undefined {
  return error instanceof Error && error.message !== "" ? error.message : undefined;
}

/**
 * bb's "confirm before archiving" setting, or null until it is read. bb asks
 * only about a thread whose archive takes others with it, and only with this
 * on; while unknown, the plugin treats it as on.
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
 * Settles drawn from the click (lib/optimistic-settles). `settle` sends bb's
 * archive request at once and draws the thread settled until bb's list
 * catches up; a failure puts the row back with a short message. `unsettle`
 * restores a settled row the same way through bb's unarchive.
 *
 * Each click sends its own request, so quick settles never wait on one
 * another, and a reload mid-settle loses nothing: the request is already on
 * its way, and bb's list shows its result.
 */
export function usePendingSettles(threads: readonly PluginSidebarThread[]) {
  const sdk = useSdk();
  const confirms = useArchiveConfirms();
  const [stored, setSettles] = useState<readonly PendingSettle[]>([]);
  const idle = stored.length === 0;
  const listing = useMemo(() => (idle ? NO_LISTING : listThreads(threads)), [idle, threads]);
  // A settle bb's list has caught up with is dropped in the render that sees
  // it, so its row draws from bb from then on.
  const settles = pruneSettles(stored, listing);
  if (settles !== stored) setSettles(settles);
  const current = useCommittedEvent(() => settles);
  const titleOf = useCommittedEvent(
    (threadId: string) => threads.find((thread) => thread.id === threadId)?.displayTitle,
  );

  const sendUnarchive = useCommittedEvent((rootId: string, threadIds: readonly string[]) => {
    setSettles((list) =>
      updateSettle(list, rootId, (entry) => ({ ...entry, unarchiveSent: true })),
    );
    void Promise.all(threadIds.map((threadId) => sdk.threads.unarchive({ threadId }))).then(
      () => {
        setSettles((list) =>
          updateSettle(list, rootId, (entry) =>
            entry.stage === "restoring" ? { ...entry, restored: true } : entry,
          ),
        );
        return undefined;
      },
      (error: unknown) => {
        setSettles((list) => updateSettle(list, rootId, () => null));
        toast.error("Couldn’t restore the thread.", { description: errorMessage(error) });
        return undefined;
      },
    );
  });

  // An unarchive waits for bb's list to show the archive it undoes, so the
  // two never race.
  useEffect(() => {
    for (const entry of dueUnarchives(settles, listing)) {
      sendUnarchive(entry.rootId, entry.threadIds);
    }
  }, [listing, sendUnarchive, settles]);

  const restore = useCommittedEvent((threadId: string, threadIds?: readonly string[]) => {
    const entry = settleDrawing(current(), threadId);
    if (entry === undefined) {
      // A thread bb already lists as settled: drawn active from the click.
      setSettles((list) => [...list, beginRestore(threadId, threadIds ?? [threadId], Date.now())]);
      return;
    }
    if (entry.stage === "restoring") return;
    setSettles((list) =>
      updateSettle(list, entry.rootId, (found) => ({ ...found, stage: "restoring" })),
    );
  });

  const archived = useCommittedEvent((rootId: string, archivedIds: readonly string[]) => {
    const entry = current().find((found) => found.rootId === rootId);
    const threadIds = [...new Set([rootId, ...archivedIds])];
    setSettles((list) =>
      updateSettle(list, rootId, (found) => ({ ...found, archived: true, threadIds })),
    );
    if (entry?.stage === "restoring") return;
    toast.message("Thread archived", {
      description: titleOf(rootId),
      action: { label: "Undo", onClick: () => restore(rootId, threadIds) },
    });
  });

  const failed = useCommittedEvent((rootId: string, error: unknown) => {
    const entry = current().find((found) => found.rootId === rootId);
    setSettles((list) => updateSettle(list, rootId, () => null));
    // An un-settle already asked for the row back.
    if (entry?.stage === "restoring") return;
    toast.error(`Couldn’t settle “${titleOf(rootId) ?? "the thread"}”`, {
      description: errorMessage(error),
    });
  });

  const settle = useCommittedEvent((threadId: string) => {
    const entry = settleDrawing(current(), threadId);
    if (entry !== undefined) {
      // Settling a row whose un-settle bb has not run yet keeps it settled.
      if (entry.stage === "restoring" && !entry.archived) {
        setSettles((list) =>
          updateSettle(list, entry.rootId, (found) => ({ ...found, stage: "archiving" })),
        );
      }
      return;
    }
    const begun = beginSettle(threads, threadId, Date.now());
    if (begun === null) return;
    setSettles((list) => [...list, begun]);
    void sdk.threads.archive({ threadId }).then(
      (result) => {
        archived(threadId, result.archivedThreadIds);
        return undefined;
      },
      (error: unknown) => {
        failed(threadId, error);
        return undefined;
      },
    );
  });

  const drawn = useMemo(() => drawSettles(threads, settles), [threads, settles]);
  return { threads: drawn, settle, unsettle: restore, confirms };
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
