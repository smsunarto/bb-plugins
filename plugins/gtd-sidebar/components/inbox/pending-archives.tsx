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
  drawSettles,
  isPlainThread,
  isSettled,
  listThreads,
  type PendingSettle,
} from "../../lib/optimistic-settles";
import { SettleRequests } from "../../lib/settle-requests";

interface ActionRequest {
  id: number;
  actionKey: string;
  thread: PluginThreadActionTarget;
}

function errorMessage(error: unknown): string | undefined {
  return error instanceof Error && error.message !== "" ? error.message : undefined;
}

/** bb's "confirm before archiving" setting as the server has it now; null when unread. */
async function readArchiveConfirms(sdk: ReturnType<typeof useSdk>): Promise<boolean | null> {
  try {
    const config = (await sdk.system.config()) as {
      generalSettings?: { confirmThreadArchive?: unknown };
    };
    const value = config.generalSettings?.confirmThreadArchive;
    return typeof value === "boolean" ? value : null;
  } catch {
    return null;
  }
}

/** The requests behind one list's instant settles, with their toasts. */
function createSettleRequests(
  sdk: ReturnType<typeof useSdk>,
  titles: ReadonlyMap<string, string>,
  publish: (settles: ReadonlyMap<string, PendingSettle>) => void,
): SettleRequests {
  const requests: SettleRequests = new SettleRequests(
    {
      archive: async (threadId) => (await sdk.threads.archive({ threadId })).archivedThreadIds,
      unarchive: async (threadId) => {
        await sdk.threads.unarchive({ threadId });
      },
    },
    {
      changed: () => publish(requests.current),
      archived: (threadId) => {
        toast.message("Thread archived", {
          description: titles.get(threadId),
          action: { label: "Undo", onClick: () => requests.undo(threadId, Date.now()) },
        });
      },
      failed: (threadId, request, error) => {
        const title = titles.get(threadId) ?? "the thread";
        toast.error(
          request === "archive" ? `Couldn’t settle “${title}”` : `Couldn’t restore “${title}”`,
          { description: errorMessage(error) },
        );
      },
    },
  );
  return requests;
}

/**
 * Instant settles (lib/optimistic-settles, lib/settle-requests). `settle`
 * reads bb's archive confirmation fresh; with it off and a plain thread, it
 * sends bb's archive request and draws the row settled until bb's list shows
 * the archive. Anything else runs `native`, bb's own Archive, with nothing
 * drawn ahead of it. A failure puts the row back with a short message.
 *
 * `unsettle` takes back a pending settle the same way, and returns false for
 * a thread with none, which the caller then unarchives itself.
 */
export function usePendingSettles(threads: readonly PluginSidebarThread[]) {
  const sdk = useSdk();
  const [titles] = useState(() => new Map<string, string>());
  const [settles, setSettles] = useState<ReadonlyMap<string, PendingSettle>>(() => new Map());
  const [requests] = useState(() => createSettleRequests(sdk, titles, setSettles));
  const idle = settles.size === 0;
  const listing = useMemo(() => (idle ? null : listThreads(threads)), [idle, threads]);

  // A settle bb has answered for and its list shows ends: its row draws from bb.
  useEffect(() => {
    if (listing !== null && settles.size > 0) {
      requests.prune((settle) => isSettled(settle, listing));
    }
  }, [listing, requests, settles]);

  const latestThreads = useCommittedEvent(() => threads);
  const reading = useRef(new Set<string>());
  const settle = useCommittedEvent((threadId: string, native: () => void) => {
    const pending = requests;
    // Settling a row whose un-settle is pending is the same settle.
    if (pending.has(threadId)) {
      pending.settle(threadId, Date.now());
      return;
    }
    if (reading.current.has(threadId)) return;
    reading.current.add(threadId);
    void readArchiveConfirms(sdk).then((confirms) => {
      reading.current.delete(threadId);
      const current = latestThreads();
      if (confirms !== false || !isPlainThread(current, threadId)) {
        native();
        return;
      }
      const title = current.find((thread) => thread.id === threadId)?.displayTitle;
      if (title !== undefined) titles.set(threadId, title);
      pending.settle(threadId, Date.now());
      return undefined;
    });
  });
  const unsettle = useCommittedEvent((threadId: string) => requests.unsettle(threadId));
  /** Whether a settle of the thread is under way here: reading the setting, or pending. */
  const isSettling = useCommittedEvent((threadId: string) => {
    const pending = requests.current.get(threadId);
    return reading.current.has(threadId) || pending?.intent === "archived";
  });

  const drawn = useMemo(() => drawSettles(threads, settles), [threads, settles]);
  return { threads: drawn, settle, unsettle, isSettling };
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
