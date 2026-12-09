/**
 * A map capped at `max` entries that forgets the least recently set one
 * first. Setting an entry again makes it the newest.
 */
export function boundedCache<K, V>(max: number) {
  const entries = new Map<K, V>();
  return {
    get: (key: K): V | undefined => entries.get(key),
    has: (key: K): boolean => entries.has(key),
    set(key: K, value: V): void {
      entries.delete(key);
      entries.set(key, value);
      if (entries.size > max) entries.delete(entries.keys().next().value as K);
    },
    delete: (key: K): void => void entries.delete(key),
    clear: (): void => entries.clear(),
    get size(): number {
      return entries.size;
    },
    /** Oldest first; a copy, so setting entries while iterating is safe. */
    keys: (): K[] => [...entries.keys()],
  };
}
