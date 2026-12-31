import { join } from "node:path";
import type { Role } from "../core/roles.ts";
import type { CaptainInput, CaptainRow, Repo, Store } from "./store.ts";

export type Captain = CaptainInput;

const THREAD_ID = /^thr_[A-Za-z0-9_-]+$/;

/**
 * The live Captains in memory, so `configure` answers "is this thread's parent
 * a Captain?" with one Map lookup. Every write goes to `data.db` first, then
 * here; the map is built from `data.db` on its first use. A bb reload starts
 * the new plugin before the old one has finished its running calls, such as a
 * move, and sends the new one its first call only after they end.
 *
 * It also holds what lives only in memory: the server machine's thread-storage
 * root (async to read, so cached for the synchronous `configure`) and the
 * pending roles `dispatch` records before Tasks returns a thread id.
 */
export type Registry = ReturnType<typeof createRegistry>;

export function createRegistry(store: Store) {
  let loaded: Map<string, Captain> | null = null;
  const captains = () =>
    (loaded ??= new Map(store.liveCaptains().map((row) => [row.threadId, withoutArchived(row)])));

  /** Captain id → task key → role, and the Captain's children before that dispatch. */
  const pending = new Map<string, Map<string, { role: Role; known: ReadonlySet<string> }>>();
  let storageRoot: string | null = null;
  /**
   * Each scanned Drive's signature as of its last refresh to every watcher:
   * the scan's own or a CLI write's. Present only while a scan runs.
   */
  const driveBaselines = new Map<string, string>();
  const listeners = new Map<string, Set<(repos: Repo[]) => void>>();
  const repoChangeListeners = new Set<(captainId: string) => void>();
  function publish(id: string) {
    for (const listen of repoChangeListeners) listen(id);
    for (const listen of listeners.get(id) ?? []) listen(captains().get(id)?.repos ?? []);
  }

  return {
    onReposChanged(listen: (captainId: string) => void) {
      repoChangeListeners.add(listen);
      return () => {
        repoChangeListeners.delete(listen);
      };
    },
    watchRepos(id: string, signal: AbortSignal, listen: (repos: Repo[]) => void) {
      if (signal.aborted) return;
      const group = listeners.get(id) ?? new Set();
      listeners.set(id, group);
      group.add(listen);
      signal.addEventListener(
        "abort",
        () => {
          group.delete(listen);
          if (!group.size) listeners.delete(id);
        },
        { once: true },
      );
      listen(captains().get(id)?.repos ?? []);
    },
    get(threadId: string | null): Captain | null {
      return threadId === null ? null : (captains().get(threadId) ?? null);
    },
    byName(name: string): Captain | null {
      const wanted = name.trim().toLowerCase();
      for (const captain of captains().values()) {
        if (captain.name.toLowerCase() === wanted) return captain;
      }
      return null;
    },
    switched(source: string, successor: string): void {
      const row = store.captain(successor);
      if (!row) throw new Error("Missing successor");
      captains().delete(source);
      pending.delete(source);
      driveBaselines.delete(source);
      captains().set(successor, withoutArchived(row));
      publish(source);
      publish(successor);
    },
    put(captain: Captain): void {
      store.putCaptain(captain);
      captains().set(captain.threadId, captain);
      publish(captain.threadId);
    },
    setRepos(captainId: string, repos: Repo[]): void {
      const captain = captains().get(captainId);
      if (captain !== undefined) captains().set(captainId, { ...captain, repos });
      publish(captainId);
    },
    archive(captainId: string, at: number): void {
      store.archiveCaptain(captainId, at);
      captains().delete(captainId);
      pending.delete(captainId);
      publish(captainId);
    },

    /** The Captain's Drive, its thread storage on the server's machine; null until the root is known. */
    driveDir(captainId: string): string | null {
      if (storageRoot === null || !THREAD_ID.test(captainId)) return null;
      return join(storageRoot, captainId);
    },
    storageRoot: () => storageRoot,
    /** What a running Drive scan compares against; undefined when none runs. */
    driveBaseline: (captainId: string) => driveBaselines.get(captainId),
    setDriveBaseline(captainId: string, signature: string | null): void {
      if (signature === null) driveBaselines.delete(captainId);
      else driveBaselines.set(captainId, signature);
    },
    setStorageRoot(root: string | null): void {
      storageRoot = root;
    },

    setPending(
      captainId: string,
      taskKey: string,
      role: Role,
      known: ReadonlySet<string> = new Set(),
    ): void {
      const roles = pending.get(captainId) ?? new Map();
      roles.set(taskKey.toUpperCase(), { role, known });
      pending.set(captainId, roles);
    },
    clearPending(captainId: string, taskKey: string): void {
      const roles = pending.get(captainId);
      roles?.delete(taskKey.toUpperCase());
      if (roles?.size === 0) pending.delete(captainId);
    },
    /**
     * The role an unknown child of this Captain gets: the pending role when
     * every pending entry names the same one, otherwise none, because
     * `configure` cannot tell which child is which. A dispatch that already
     * knew the child before it started is not its candidate, so a crew thread
     * of a retired role, which every dispatch knew, gets none.
     */
    pendingRole(captainId: string, threadId: string): Role | null {
      const candidates = [...(pending.get(captainId)?.values() ?? [])].filter(
        (entry) => !entry.known.has(threadId),
      );
      const roles = new Set(candidates.map((entry) => entry.role));
      const [only] = roles;
      return roles.size === 1 && only !== undefined ? only : null;
    },
  };
}

function withoutArchived({ archivedAt: _archived, ...captain }: CaptainRow): Captain {
  return captain;
}
