import { conflictPathFor, sameDigest, type FileDigest, type SyncManifest } from "./sync-paths.ts";

export type SyncConflict = {
  /** Original relative path that changed on both server and host. */
  path: string;
  /** Where the host's conflicting bytes are preserved on server and mirrors. */
  conflictPath: string;
  kind: "modify-modify" | "server-delete-host-modify";
};

export type PushWrite = {
  path: string;
  /** The host's current sha256 (null when absent), used for CAS on the host. */
  expectedHostSha256: string | null;
};

export type PushDelete = {
  path: string;
  /** The host's current sha256, used for CAS on the host. */
  expectedHostSha256: string;
};

export type SyncPlan = {
  /** Paths to read from host and write to server. */
  pullWrites: string[];
  /** Paths deleted on host to delete from server. */
  pullDeletes: string[];
  /** Paths to write from server to host (includes server winners on conflict). */
  pushWrites: PushWrite[];
  /** Paths deleted on server to delete from host. */
  pushDeletes: PushDelete[];
  /**
   * Conflicts where both server and host diverged: read host's bytes at `path`,
   * write them to `conflictPath` on the server (and then push `conflictPath` back
   * to the host), while keeping the server's state at `path`.
   */
  conflicts: SyncConflict[];
  /** Paths modified on server and deleted on host; server version is restored on host. */
  restoredOnHost: string[];
};

function ownDigest(manifest: SyncManifest, path: string): FileDigest | undefined {
  return Object.hasOwn(manifest, path) ? manifest[path] : undefined;
}

/** True when `path` equals or lies beneath any excluded path (symlink or oversized entry). */
export function isExcludedSyncPath(path: string, excluded: readonly string[] | undefined): boolean {
  if (!excluded || excluded.length === 0) return false;
  for (const item of excluded) {
    if (path === item || path.startsWith(`${item}/`)) return true;
  }
  return false;
}

function planSinglePath(
  path: string,
  s: FileDigest | undefined,
  h: FileDigest | undefined,
  b: FileDigest | undefined,
  hostSlug: string,
  timestamp: string,
  plan: SyncPlan,
): void {
  // 1. Already converged.
  if (sameDigest(s, h)) return;

  // 2. Only the server changed (host still matches base).
  if (sameDigest(h, b)) {
    if (s !== undefined) plan.pushWrites.push({ path, expectedHostSha256: h?.sha256 ?? null });
    else if (h !== undefined) plan.pushDeletes.push({ path, expectedHostSha256: h.sha256 });
    return;
  }

  // 3. Only the host changed (server still matches base).
  if (sameDigest(s, b)) {
    if (h !== undefined) plan.pullWrites.push(path);
    else if (s !== undefined) plan.pullDeletes.push(path);
    return;
  }

  // 4. Both sides changed differently since base.
  if (s !== undefined && h === undefined) {
    // Server modified while host deleted: restore server's modified version on host.
    plan.pushWrites.push({ path, expectedHostSha256: null });
    plan.restoredOnHost.push(path);
    return;
  }

  // Host has new/modified bytes (`h !== undefined`) that disagree with server (`s`).
  // Preserve host's bytes as a conflict copy and converge `path` to server's state.
  const conflictPath = conflictPathFor(path, hostSlug, timestamp);
  if (s !== undefined) {
    plan.conflicts.push({ path, conflictPath, kind: "modify-modify" });
    plan.pushWrites.push({ path, expectedHostSha256: h!.sha256 });
  } else {
    plan.conflicts.push({ path, conflictPath, kind: "server-delete-host-modify" });
    plan.pushDeletes.push({ path, expectedHostSha256: h!.sha256 });
  }
}

/**
 * Pure 3-way reconciliation between `server` (S), `host` (H), and their last
 * agreed snapshot `base` (B). Never silently loses a concurrent edit: when both
 * sides modified the same path (or server deleted what host modified), the host's
 * bytes are preserved under `conflicts/<hostSlug>-<timestamp>-<rand>/<path>` while
 * the server's state remains canonical at `<path>`.
 *
 * Paths listed in `excludedHostPaths` or `excludedServerPaths` (symlinks, symlinked
 * directories, or oversized files omitted from the walk) are skipped so omitted entries
 * can never trigger deletions on the opposite side.
 */
export function planSync(args: {
  server: SyncManifest;
  host: SyncManifest;
  base: SyncManifest;
  hostSlug: string;
  timestamp: string;
  excludedHostPaths?: readonly string[];
  excludedServerPaths?: readonly string[];
}): SyncPlan {
  const { server, host, base, hostSlug, timestamp, excludedHostPaths, excludedServerPaths } = args;
  const allPaths = new Set<string>([
    ...Object.keys(server),
    ...Object.keys(host),
    ...Object.keys(base),
  ]);
  const sorted = [...allPaths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const plan: SyncPlan = {
    pullWrites: [],
    pullDeletes: [],
    pushWrites: [],
    pushDeletes: [],
    conflicts: [],
    restoredOnHost: [],
  };

  for (const path of sorted) {
    if (
      isExcludedSyncPath(path, excludedHostPaths) ||
      isExcludedSyncPath(path, excludedServerPaths)
    ) {
      continue;
    }
    planSinglePath(
      path,
      ownDigest(server, path),
      ownDigest(host, path),
      ownDigest(base, path),
      hostSlug,
      timestamp,
      plan,
    );
  }

  return plan;
}
