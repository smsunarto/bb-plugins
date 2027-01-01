import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { SyncManifest } from "../../core/sync-paths.ts";
import { writeJsonAtomic } from "../../files/json.ts";

type StoredBase = { version: 1; syncedAt: number; files: SyncManifest };

const isSafeHostId = (hostId: string) => /^[a-zA-Z0-9._-]+$/.test(hostId);

/**
 * The manifest each machine's mirror and the server last agreed on, one file a
 * machine. Without one, a sync cannot tell a deletion from a new file.
 */
export function baseManifests({ pluginDir, tmpDir }: { pluginDir: string; tmpDir: string }) {
  const pathOf = (hostId: string) => {
    if (!isSafeHostId(hostId)) throw new Error(`Invalid host id: ${JSON.stringify(hostId)}`);
    return join(pluginDir, "sync-state", `${hostId}.json`);
  };
  return {
    async read(hostId: string): Promise<SyncManifest> {
      const base = Object.create(null) as SyncManifest;
      try {
        const stored = JSON.parse(await readFile(pathOf(hostId), "utf8")) as StoredBase;
        if (stored.version === 1) Object.assign(base, stored.files);
      } catch {
        // The first sync with this machine starts from nothing.
      }
      return base;
    },
    write: (hostId: string, files: SyncManifest) => {
      const stored: StoredBase = { version: 1, syncedAt: Date.now(), files };
      return writeJsonAtomic(pathOf(hostId), tmpDir, stored, { pretty: true });
    },
    async remove(hostId: string): Promise<void> {
      if (isSafeHostId(hostId)) await unlink(pathOf(hostId)).catch(() => undefined);
    },
  };
}
