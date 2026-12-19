import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  EPHEMERAL_SECRET_TTL_MS,
  type HostStoreEphemeralSecretsInput,
  type StoreEphemeralSecretsOutput,
  type StoredEphemeralSecret,
  variableNameSchema,
} from "../shared/schema.ts";

const EPHEMERAL_SUBDIR = "ephemeral-secrets";
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
const STALE_TEMP_FILE_MS = 5 * 60 * 1000;
const SECRET_FILE_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)-(\d+)-[0-9a-f]{16}\.secret$/u;

export interface EphemeralSecretStoreOptions {
  /** Clock override for tests. */
  now?: () => number;
  /** Default TTL when input omits `ttlMs` (defaults to 24 hours). */
  defaultTtlMs?: number;
  /** Interval for periodic expired-file cleanup (defaults to 15 minutes). */
  cleanupIntervalMs?: number;
  /** Optional startup root directory to sweep immediately on creation. */
  startupRootDir?: string;
}

export interface EphemeralSecretStore {
  /** Write each secret to an atomic 0600 file inside `<rootDir>/ephemeral-secrets`. */
  store(input: HostStoreEphemeralSecretsInput, rootDir: string): StoreEphemeralSecretsOutput;
  /** Sweep expired secret files and stale temp files from one or all known directories. */
  cleanupExpired(rootDir?: string): number;
  /** Stop the periodic cleanup timer. */
  dispose(): void;
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(dir, 0o700);
  }
}

function writeAtomicSecretFile(dir: string, finalPath: string, value: string, name: string): void {
  const tmpPath = join(dir, `.tmp-${randomBytes(8).toString("hex")}`);
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    writeFileSync(fd, value, { encoding: "utf8" });
    closeSync(fd);
    fd = null;
    if (process.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, finalPath);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort close on failure.
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup of temp file.
    }
    const code =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof error.code === "string"
        ? error.code
        : null;
    throw new Error(
      code
        ? `Could not write ephemeral secret ${name} (${code}).`
        : `Could not write ephemeral secret ${name}.`,
      { cause: error },
    );
  }
}

function tryUnlink(filePath: string): boolean {
  try {
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function shouldRemoveEntry(fullPath: string, entry: string, currentTime: number): boolean {
  const match = SECRET_FILE_PATTERN.exec(entry);
  if (match) {
    const expiresAt = Number(match[2]);
    return !Number.isFinite(expiresAt) || currentTime >= expiresAt;
  }
  if (!entry.startsWith(".tmp-")) return false;
  try {
    return currentTime - statSync(fullPath).mtimeMs >= STALE_TEMP_FILE_MS;
  } catch {
    return false;
  }
}

function sweepDirectory(ephemeralDir: string, currentTime: number): number {
  let entries: string[];
  try {
    entries = readdirSync(ephemeralDir);
  } catch {
    return 0;
  }

  let removed = 0;
  for (const entry of entries) {
    const fullPath = join(ephemeralDir, entry);
    if (shouldRemoveEntry(fullPath, entry, currentTime) && tryUnlink(fullPath)) {
      removed += 1;
    }
  }
  return removed;
}

/**
 * Host-side store for ephemeral pasted secrets.
 *
 * Each secret is written atomically with mode `0600` inside a `0700` directory
 * scoped to this plugin on the host daemon. Filenames embed their expiration
 * timestamp so expired files are cleaned up on startup, on every write, and on
 * a periodic unref'd timer without reading any secret contents.
 */
export function createEphemeralSecretStore(
  options: EphemeralSecretStoreOptions = {},
): EphemeralSecretStore {
  const now = options.now ?? Date.now;
  const defaultTtlMs = options.defaultTtlMs ?? EPHEMERAL_SECRET_TTL_MS;
  const cleanupIntervalMs = options.cleanupIntervalMs ?? CLEANUP_INTERVAL_MS;
  const knownDirs = new Set<string>();
  let cleanupTimer: ReturnType<typeof setInterval> | null = null;

  const ensureTimer = () => {
    if (cleanupTimer !== null || cleanupIntervalMs <= 0) return;
    cleanupTimer = setInterval(() => {
      const currentTime = now();
      for (const dir of knownDirs) {
        sweepDirectory(dir, currentTime);
      }
    }, cleanupIntervalMs);
    cleanupTimer.unref();
  };

  const trackAndSweep = (rootDir: string): string => {
    const ephemeralDir = join(rootDir, EPHEMERAL_SUBDIR);
    knownDirs.add(ephemeralDir);
    ensureTimer();
    sweepDirectory(ephemeralDir, now());
    return ephemeralDir;
  };

  if (options.startupRootDir) {
    trackAndSweep(options.startupRootDir);
  }

  return {
    store(input, rootDir) {
      const ephemeralDir = trackAndSweep(rootDir);
      ensurePrivateDir(ephemeralDir);

      const seenNames = new Set<string>();
      for (const item of input.secrets) {
        const parsedName = variableNameSchema.safeParse(item.name);
        if (!parsedName.success) {
          throw new Error(
            "Variable name must start with a letter or underscore and contain only letters, digits, and underscores.",
          );
        }
        if (seenNames.has(parsedName.data)) {
          throw new Error(`Duplicate variable name: ${parsedName.data}.`);
        }
        seenNames.add(parsedName.data);
      }

      const ttlMs = input.ttlMs ?? defaultTtlMs;
      const expiresAt = now() + ttlMs;
      const stored: StoredEphemeralSecret[] = [];
      const writtenPaths: string[] = [];

      try {
        for (const item of input.secrets) {
          const fileName = `${item.name}-${expiresAt}-${randomBytes(8).toString("hex")}.secret`;
          const filePath = join(ephemeralDir, fileName);
          writeAtomicSecretFile(ephemeralDir, filePath, item.value, item.name);
          writtenPaths.push(filePath);
          stored.push({
            name: item.name,
            filePath,
            expiresAt,
          });
        }
      } catch (error) {
        for (const path of writtenPaths) {
          try {
            unlinkSync(path);
          } catch {
            // Best-effort rollback if a later secret in the batch fails.
          }
        }
        throw error;
      }

      return { stored };
    },

    cleanupExpired(rootDir) {
      const currentTime = now();
      if (rootDir) {
        const dir = join(rootDir, EPHEMERAL_SUBDIR);
        knownDirs.add(dir);
        return sweepDirectory(dir, currentTime);
      }
      let removed = 0;
      for (const dir of knownDirs) {
        removed += sweepDirectory(dir, currentTime);
      }
      return removed;
    },

    dispose() {
      if (cleanupTimer !== null) {
        clearInterval(cleanupTimer);
        cleanupTimer = null;
      }
      knownDirs.clear();
    },
  };
}
