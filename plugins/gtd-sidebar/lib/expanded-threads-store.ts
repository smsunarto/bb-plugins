import type { BbPluginApi } from "@get-bb/plugin-sdk";

const EXPANDED_THREADS_KV_KEY = "preference:expandedThreads";

function sanitizeThreadIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) return null;
    if (!seen.has(item)) {
      seen.add(item);
      ids.push(item);
    }
  }
  return ids;
}

export function createExpandedThreadsStore(bb: BbPluginApi, onChange: () => void = () => {}) {
  return {
    async read(): Promise<string[]> {
      const stored = await bb.storage.kv.get<unknown>(EXPANDED_THREADS_KV_KEY);
      if (stored === undefined) return [];
      const parsed = sanitizeThreadIds(stored);
      if (parsed !== null) return parsed;
      bb.log.warn("stored expandedThreads is invalid; using empty list");
      return [];
    },
    async write(threadIds: string[]): Promise<string[]> {
      const next = sanitizeThreadIds(threadIds) ?? [];
      await bb.storage.kv.set(EXPANDED_THREADS_KV_KEY, next);
      onChange();
      return next;
    },
  };
}
