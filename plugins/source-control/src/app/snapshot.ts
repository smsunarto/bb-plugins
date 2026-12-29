/**
 * The last row each thread's tab drew, kept in localStorage so the tab paints
 * at once on the next visit while the read is still on its way. Versioned,
 * size- and age-capped; anything unreadable is dropped, never trusted.
 *
 * Backed by a module-level write-through cache so thread switches avoid
 * synchronous 200 KB JSON.parse + zod validation on every mount, while staying
 * consistent across cross-tab `storage` events and direct storage mutations.
 */
import {
  isInternalBranch,
  threadChangeSchema,
  type CheckoutChange,
  type ThreadChange,
} from "../core/change.ts";

const KEY = "source-control:snapshot:v2";
/** Rows from before a shared checkout's work showed only on the threads that did it. */
const OLD_KEY = "source-control:snapshot:v1";
const MAX_ENTRIES = 40;
const MAX_BYTES = 200_000;
const MAX_AGE_MS = 14 * 24 * 60 * 60_000;

type StoredEntry = { row: unknown; savedAt: number };
type CachedEntry = { serialized?: string } & (
  | { row: CheckoutChange; savedAt: number; validated: true }
  | { row: unknown; savedAt: number; validated: false }
);

let cache: Map<string, CachedEntry> | null = null;
/** Last raw string observed in localStorage for `KEY`; detects external writes or clears. */
let lastRaw: string | null | undefined;
let storageListening = false;

function invalidateCache(): void {
  cache = null;
  lastRaw = undefined;
}

function ensureStorageListener(): void {
  if (storageListening || typeof window === "undefined") return;
  window.addEventListener("storage", (event) => {
    if (event.key === null || event.key === KEY) invalidateCache();
  });
  storageListening = true;
}

function readRaw(): string | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(KEY);
  } catch {
    return null;
  }
}

function ensureCache(): Map<string, CachedEntry> {
  ensureStorageListener();
  const raw = readRaw();
  if (cache !== null && raw === lastRaw) return cache;
  const next = new Map<string, CachedEntry>();
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object") {
        for (const [threadId, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (
            value &&
            typeof value === "object" &&
            typeof (value as StoredEntry).savedAt === "number" &&
            "row" in value
          ) {
            next.set(threadId, {
              row: (value as StoredEntry).row,
              savedAt: (value as StoredEntry).savedAt,
              validated: false,
            });
          }
        }
      }
    } catch {
      // Unreadable payload: start clean.
    }
  }
  cache = next;
  lastRaw = raw;
  return next;
}

/**
 * What of a row is worth painting before the next read: a checkout as it was
 * read, on the thread's own branch. Its problems were that visit's, and a row
 * with nothing read, or on a leftover GitButler branch, says nothing of now.
 */
function keepable(row: ThreadChange): CheckoutChange | null {
  if (row.state !== "checkout" || !row.local.read) return null;
  const { checkedOut } = row.local.read.value;
  if (isInternalBranch(checkedOut) || (checkedOut !== null && row.branch === null)) return null;
  if (!row.local.problem && !row.forge.problem) return row;
  return {
    ...row,
    local: { ...row.local, problem: null },
    forge: { ...row.forge, problem: null },
  };
}

export function readSnapshot(threadId: string, now = Date.now()): CheckoutChange | undefined {
  const map = ensureCache();
  const entry = map.get(threadId);
  if (!entry) return undefined;
  if (now - entry.savedAt > MAX_AGE_MS) {
    map.delete(threadId);
    return undefined;
  }
  if (entry.validated) return entry.row;
  const parsed = threadChangeSchema.safeParse(entry.row);
  const row = parsed.success ? keepable(parsed.data) : null;
  if (!row) {
    map.delete(threadId);
    return undefined;
  }
  map.set(threadId, { row, savedAt: entry.savedAt, validated: true });
  return row;
}

export function writeSnapshot(threadId: string, row: ThreadChange, now = Date.now()): void {
  const map = ensureCache();
  const kept = keepable(row);
  if (kept) map.set(threadId, { row: kept, savedAt: now, validated: true });
  // A thread that has no checkout now keeps nothing of the one it had.
  else if (row.state !== "none" || !map.delete(threadId)) return;
  const entries = [...map.entries()]
    .filter(([, entry]) => now - entry.savedAt <= MAX_AGE_MS)
    .toSorted(([, a], [, b]) => b.savedAt - a.savedAt)
    .slice(0, MAX_ENTRIES);
  // Entries are replaced on write or validation. Reuse their encoded properties
  // and stop at the first overflow instead of re-encoding the whole cache per eviction.
  const properties: string[] = [];
  let length = 2; // enclosing braces
  for (const [id, entry] of entries) {
    entry.serialized ??= `${JSON.stringify(id)}:${JSON.stringify({ row: entry.row, savedAt: entry.savedAt })}`;
    length += entry.serialized.length + (properties.length ? 1 : 0);
    if (length > MAX_BYTES) break;
    properties.push(entry.serialized);
  }
  const text = `{${properties.join(",")}}`;
  cache = new Map(entries.slice(0, properties.length));
  try {
    localStorage.removeItem(OLD_KEY);
    localStorage.setItem(KEY, text);
    lastRaw = text;
  } catch {
    // Storage full or unavailable: the snapshot is only a head start.
    lastRaw = readRaw();
  }
}
