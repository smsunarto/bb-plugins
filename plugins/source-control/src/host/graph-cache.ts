/**
 * Bounded LRU cache for immutable commit-graph and commit-pair queries on
 * the host, keyed by `(commonDir, op, ...commitShas)`. Working-tree edits
 * never invalidate immutable commit objects, so repeated workspace refreshes
 * skip unchanged `rev-list`, `merge-base`, `log`, and `--cherry-mark` spawns.
 */

const MAX_GRAPH_CACHE = 2_048;
const COMMIT_SHA = /^[0-9a-f]{40,64}$/i;

const cache = new Map<string, unknown>();

export function isCommitSha(value: string): boolean {
  return COMMIT_SHA.test(value);
}

/**
 * Reads or computes an immutable commit-graph result. Only caches when every
 * non-empty `shas` entry is a full commit SHA (never a mutable ref name).
 */
export async function cachedGraph<T>(
  commonDir: string,
  op: string,
  shas: readonly string[],
  load: () => Promise<T>,
): Promise<T> {
  const cacheable =
    commonDir !== "" && shas.length > 0 && shas.every((part) => part === "" || isCommitSha(part));
  if (!cacheable) return load();
  const key = `${commonDir}\0${op}\0${shas.join("\0")}`;
  if (cache.has(key)) {
    const hit = cache.get(key) as T;
    // Refresh recency for LRU eviction.
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }
  const value = await load();
  if (cache.size >= MAX_GRAPH_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
  return value;
}

/** Clears the host commit-graph cache (for tests). */
export function clearGraphCache(): void {
  cache.clear();
}
