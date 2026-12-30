import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  experimental_useThreadActions as useThreadActions,
  useSdk,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import { bbSaysPlain, drawSettles } from "../../lib/optimistic-settles";
import { archivedTogether } from "../../lib/settled-threads";
import { SettleOwner, type SettleBb, type SettleView } from "../../lib/settle-owner";
import type { ThreadActionTarget } from "../../lib/thread-action-target";

interface ActionRequest {
  id: number;
  actionKey: string;
  thread: ThreadActionTarget;
}

type Sdk = ReturnType<typeof useSdk>;

/** What one `threads.list` takes. */
const IDS_PER_READ = 200;

function errorMessage(error: unknown): string | undefined {
  return error instanceof Error && error.message !== "" ? error.message : undefined;
}

/** What the owner reads from and writes to bb, through the plugin SDK. */
function settleBb(sdk: Sdk): SettleBb {
  return {
    archiveConfirms: async () => {
      try {
        const config = (await sdk.system.config()) as {
          generalSettings?: { confirmThreadArchive?: unknown };
        };
        const value = config.generalSettings?.confirmThreadArchive;
        return typeof value === "boolean" ? value : null;
      } catch {
        return null;
      }
    },
    // The thread's own links as bb has them now (it may have been moved since
    // the list loaded), and every link bb's archive follows from it, hidden
    // and archived threads included: its cascade, its children and threads
    // sourced from it.
    //
    // Known gap: a hidden thread linked only by `lifecycleOwnerThreadId`
    // (Workflows' workers) shows in none of these reads, and bb's archive
    // takes it along. bb's own Archive has the same blind spot: it plans from
    // the same visible-only cascade, so it archives such a thread without
    // asking too. Undo restores every id bb reports archived, as bb's does.
    isPlain: async (threadId) => {
      try {
        const [thread, cascade, descendants, sourced] = await Promise.all([
          sdk.threads.get({ threadId }),
          sdk.threads.experimental_listCascade({ threadIds: [threadId], action: "archive" }),
          sdk.threads.experimental_listDescendants({
            threadIds: [threadId],
            includeArchived: true,
            includeHidden: true,
          }),
          sdk.threads.list({ sourceThreadId: threadId, includeHidden: true, limit: 1 }),
        ]);
        return bbSaysPlain(threadId, {
          thread,
          cascade: cascade.threads,
          descendants: descendants.threads,
          sourced,
        });
      } catch {
        return false;
      }
    },
    archive: async (threadId) => (await sdk.threads.archive({ threadId })).archivedThreadIds,
    unarchive: async (threadId) => {
      await sdk.threads.unarchive({ threadId });
    },
    archivedWith: async ({ id, archivedAt }) => {
      const { threads } = await sdk.threads.experimental_listDescendants({
        threadIds: [id],
        includeArchived: true,
        includeHidden: true,
      });
      const ids = threads.flatMap(({ descendantIds }) => descendantIds);
      const under: { id: string; archivedAt: number | null }[] = [];
      for (let at = 0; at < ids.length; at += IDS_PER_READ) {
        const threadIds = ids.slice(at, at + IDS_PER_READ);
        under.push(
          ...(await sdk.threads.list({
            threadIds,
            archived: true,
            includeHidden: true,
            limit: IDS_PER_READ,
          })),
        );
      }
      const order = new Map(ids.map((threadId, index) => [threadId, index]));
      under.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
      return archivedTogether(archivedAt, under);
    },
    isArchived: async (threadId) => {
      try {
        const thread = await sdk.threads.get({ threadId });
        return thread.archivedAt !== null;
      } catch {
        return null;
      }
    },
  };
}

/** One line naming what an un-settle or Undo left archived. */
export function notRestoredMessage(
  title: string,
  stayed: { thread: boolean; others: number },
): string {
  const others = stayed.others === 1 ? "1 thread" : `${stayed.others} threads`;
  if (stayed.others === 0) return `Couldn’t restore “${title}”`;
  if (!stayed.thread) return `Couldn’t restore ${others} archived with “${title}”`;
  return `Couldn’t restore “${title}” or ${others} archived with it`;
}

// One owner per bb client: every mount in the window shares its settles.
const owners = new WeakMap<Sdk, SettleOwner>();

function settleOwnerFor(sdk: Sdk): SettleOwner {
  let owner = owners.get(sdk);
  if (owner === undefined) {
    const created: SettleOwner = new SettleOwner(settleBb(sdk), {
      archived: (threadId, archivedIds, title) => {
        toast.message("Thread archived", {
          description: title,
          action: { label: "Undo", onClick: () => created.undo(threadId, archivedIds, title) },
        });
      },
      failed: (title, error) => {
        toast.error(`Couldn’t settle “${title}”`, { description: errorMessage(error) });
      },
      notRestored: (title, stayed, error) => {
        toast.error(notRestoredMessage(title, stayed), { description: errorMessage(error) });
      },
      notStarted: (title) => {
        toast.error(`Couldn’t settle “${title}”`, {
          description: "The sidebar closed before bb answered. Settle it again.",
        });
      },
    });
    owner = created;
    owners.set(sdk, owner);
  }
  return owner;
}

/** The window's settle owner. */
export function useSettleOwner(): SettleOwner {
  return settleOwnerFor(useSdk());
}

/**
 * The list's settle waits for its rows: a stable object that follows the
 * list's current owner, so a row re-renders only when its own wait changes.
 */
export class SettleWaits {
  private owner: SettleOwner | null = null;
  private release = () => {};
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  isBusy(threadId: string): boolean {
    return this.owner?.isBusy(threadId) ?? false;
  }

  /** Follows `owner`; returns the release for an effect's cleanup. */
  follow(owner: SettleOwner): () => void {
    this.owner = owner;
    this.release = owner.subscribe(() => this.emit());
    this.emit();
    return () => {
      this.release();
      this.owner = null;
    };
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export const SettleWaitsContext = createContext<SettleWaits | null>(null);

const neverBusy = () => false;
const noSubscription = () => () => {};

/** Why the thread's Settle or Un-settle waits, or null when it does not. */
export function useSettleWait(threadId: string): string | null {
  const waits = useContext(SettleWaitsContext);
  const busy = useSyncExternalStore(
    waits?.subscribe ?? noSubscription,
    waits === null ? neverBusy : () => waits.isBusy(threadId),
  );
  return busy ? SETTLE_WAIT_REASON : null;
}

export const SETTLE_WAIT_REASON = "Waiting for bb’s answer";

/**
 * `threads` with each instant settle drawn on it (lib/settle-owner). Mounting
 * registers this list with the owner: bb's own entries (`bbThreads`, whose
 * objects bb replaces whenever a thread changes), and `native`, bb's own
 * Archive, which a settle runs when it is not instant.
 */
export function useSettles(
  threads: readonly PluginSidebarThread[],
  bbThreads: readonly PluginSidebarThread[],
  native: (thread: PluginSidebarThread) => void,
) {
  const owner = useSettleOwner();
  const entries = useSyncExternalStore(owner.subscribe, owner.snapshot);
  const bbById = useMemo(
    () => new Map(bbThreads.map((thread) => [thread.id, thread])),
    [bbThreads],
  );
  const listed = useCommittedEvent((threadId: string) => bbById.get(threadId));
  const runNative = useCommittedEvent(native);
  useEffect(() => {
    const view: SettleView = { listed, native: runNative };
    return owner.attach(view);
  }, [owner, listed, runNative]);
  // A settle ends once bb's list sends a newer entry for its thread.
  useEffect(() => {
    if (entries.size > 0) owner.prune((threadId) => bbById.get(threadId));
  }, [owner, bbById, entries]);
  const [waits] = useState(() => new SettleWaits());
  useEffect(() => waits.follow(owner), [waits, owner]);
  const drawn = useMemo(
    () => drawSettles(threads, entries, (threadId) => bbById.get(threadId)),
    [threads, entries, bbById],
  );
  return { owner, waits, threads: drawn };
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
  const runAction = useCommittedEvent((thread: ThreadActionTarget, actionKey: string) => {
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
