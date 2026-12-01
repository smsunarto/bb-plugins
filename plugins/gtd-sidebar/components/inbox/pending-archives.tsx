import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  experimental_useThreadActions as useThreadActions,
  useSdk,
  type PluginSidebarThread,
  type PluginThreadActionTarget,
} from "@get-bb/plugin-sdk/app";
import { useCommittedEvent } from "../../hooks/use-committed-event";
import {
  drawSettles,
  listThreads,
  nextRunnable,
  nextSettleDeadline,
  type Listing,
} from "../../lib/optimistic-settles";
import { settleStoreFor, type SettleStore } from "../../lib/settle-store";
import { ARCHIVE_ACTION_KEY, toThreadActionTarget } from "../../lib/thread-action-target";

const ARCHIVE_KEYS = [ARCHIVE_ACTION_KEY];
/** How long a runner waits for bb to register a thread's Archive before giving the settle up. */
const ARCHIVE_ENTRY_WAIT_MS = 2_000;
const NO_LISTING: Listing = new Map();

interface ActionRequest {
  id: number;
  actionKey: string;
  thread: PluginThreadActionTarget;
}

/** The settle store for this bb client, with bb's confirmation setting loading. */
export function useSettleStore(): SettleStore {
  const sdk = useSdk();
  const store = settleStoreFor(sdk);
  useEffect(() => store.loadConfirms(sdk), [sdk, store]);
  return store;
}

/**
 * The settle store's queue, read against `threads`, and the runner that
 * starts its next Archive. Any surface that accepts settles mounts it: the
 * list, and the phone header when no list is mounted. `listing` is empty
 * while there are no settles, so an idle list builds nothing.
 */
export function useSettleQueue(store: SettleStore, threads: readonly PluginSidebarThread[]) {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const idle = snapshot.settles.length === 0;
  const listing = useMemo(() => (idle ? NO_LISTING : listThreads(threads)), [idle, threads]);
  const next = idle ? undefined : nextRunnable(snapshot.settles, listing, snapshot.at);
  const root = next === undefined ? undefined : listing.get(next.rootId);
  const runner =
    next === undefined ? null : (
      <ArchiveRunner
        key={`${next.rootId}:${next.settledAt}`}
        store={store}
        rootId={next.rootId}
        root={root}
        listing={listing}
      />
    );
  return { snapshot, listing, runner };
}

/**
 * Settles, drawn from the click, each run through bb's own Archive. bb's
 * action owns the cascade confirmation, the split-pane cleanup and the Undo
 * toast; lib/optimistic-settles decides how each row draws until bb's list
 * shows the archive, and lib/settle-store keeps the settles past this list's
 * unmount.
 *
 * bb drops an archive whose cascade lookup is still in flight when the next
 * one starts, so archives start one at a time: the next waits until the last
 * leaves the active list. The row is already drawn as settled, so the wait is
 * not seen.
 *
 * `unsettle` is bb's unarchive; a thread a pending settle still draws is held
 * until bb's archive lands, so the two never race.
 */
export function usePendingSettles(
  threads: readonly PluginSidebarThread[],
  unsettle: (threadId: string) => void,
) {
  const store = useSettleStore();
  const { snapshot, listing, runner } = useSettleQueue(store, threads);
  const { settles, at } = snapshot;
  const idle = settles.length === 0;

  // Each list update is read into the store: a root leaving the active list
  // is stamped, so its return (bb's Undo, a rollback) ends the settle, and
  // ended settles are dropped at once, so a stale entry never draws again.
  useEffect(() => {
    if (!idle) store.reconcile(listing, Date.now());
  }, [idle, listing, store]);

  // Phases change on the clock at known deadlines; the store steps its clock
  // then, so every surface redraws on time.
  const tick = useCommittedEvent(() => store.reconcile(listing, Date.now()));
  useEffect(() => {
    const deadline = nextSettleDeadline(settles, at);
    if (deadline === null) return;
    const timer = setTimeout(tick, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [settles, at, tick]);

  // An un-settle held for bb's archive is sent once the archive lands, once.
  useEffect(() => {
    if (settles.length === 0) return;
    for (const threadId of store.takeLandedUndos(listing)) unsettle(threadId);
  }, [listing, settles, store, unsettle]);

  const settle = useCommittedEvent((threadId: string) => {
    // A second settle of a thread already settling, from the palette or the
    // header, is the same settle, unless bb never took the first.
    store.settle(threads, threadId, Date.now());
  });
  const restore = useCommittedEvent((threadId: string) => {
    if (!store.unsettle(threadId, Date.now())) unsettle(threadId);
  });

  const drawn = useMemo(
    () => (idle ? threads : drawSettles(threads, listing, settles, at)),
    [idle, threads, listing, settles, at],
  );
  return { threads: drawn, settle, unsettle: restore, runner, confirms: store.confirms };
}

/**
 * Starts one settle's Archive. The registry binds an action to one thread
 * through a hook, and a list must not subscribe every row to it to settle
 * one, so the settle whose turn it is mounts this runner. It claims the turn
 * from the store, so of two mounted lists only one starts it, and leaves the
 * rest to bb's action, which resolves before its archive does.
 *
 * It reads the thread as listed now. A thread bb no longer lists active has
 * nothing left to archive; one whose Archive bb disables, or never registers,
 * cannot be settled, and its row draws as bb lists it again.
 */
function ArchiveRunner({
  store,
  rootId,
  root,
  listing,
}: {
  store: SettleStore;
  rootId: string;
  root: PluginSidebarThread | undefined;
  listing: Listing;
}) {
  const target = useMemo(() => (root ? toThreadActionTarget(root) : null), [root]);
  if (target === null || root?.isArchived) return <DropSettle store={store} rootId={rootId} />;
  return <StartArchive store={store} rootId={rootId} target={target} listing={listing} />;
}

function DropSettle({ store, rootId }: { store: SettleStore; rootId: string }) {
  useEffect(() => store.drop(rootId, Date.now()), [rootId, store]);
  return null;
}

function StartArchive({
  store,
  rootId,
  target,
  listing,
}: {
  store: SettleStore;
  rootId: string;
  target: PluginThreadActionTarget;
  listing: Listing;
}) {
  const [entry] = useThreadActions(target, { keys: ARCHIVE_KEYS });
  const started = useRef(false);
  useEffect(() => {
    // Once per settle: a strict-mode remount keeps the ref.
    if (started.current) return;
    if (entry === undefined) {
      const timer = setTimeout(() => store.drop(rootId, Date.now()), ARCHIVE_ENTRY_WAIT_MS);
      return () => clearTimeout(timer);
    }
    started.current = true;
    if (entry.action.disabled === true) {
      store.drop(rootId, Date.now());
      return;
    }
    if (!store.start(rootId, listing, Date.now())) return;
    // A rejection means bb never took the archive; its own toast says why.
    entry.action.run().catch(() => store.drop(rootId, Date.now()));
  }, [entry, listing, rootId, store]);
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
