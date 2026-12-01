import type { BbPluginApi } from "@get-bb/plugin-sdk";

const EXPANDED_THREADS_KV_KEY = "preference:expandedThreads";
const AUTOMATION_THREADS_KV_KEY = "shelf:automation";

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

export type ThreadIdListStore = ReturnType<typeof createThreadIdListStore>;

/** A list of thread ids in plugin KV under `key`; an invalid stored value reads as empty. */
function createThreadIdListStore(bb: BbPluginApi, key: string, onChange: () => void) {
  return {
    async read(): Promise<string[]> {
      const stored = await bb.storage.kv.get<unknown>(key);
      if (stored === undefined) return [];
      const parsed = sanitizeThreadIds(stored);
      if (parsed !== null) return parsed;
      bb.log.warn(`stored ${key} is invalid; using empty list`);
      return [];
    },
    async write(threadIds: string[]): Promise<string[]> {
      const next = sanitizeThreadIds(threadIds) ?? [];
      await bb.storage.kv.set(key, next);
      onChange();
      return next;
    },
  };
}

export function createExpandedThreadsStore(bb: BbPluginApi, onChange: () => void = () => {}) {
  return createThreadIdListStore(bb, EXPANDED_THREADS_KV_KEY, onChange);
}

/** Threads the user shelved on Automation. */
export function createAutomationThreadsStore(bb: BbPluginApi, onChange: () => void = () => {}) {
  return createThreadIdListStore(bb, AUTOMATION_THREADS_KV_KEY, onChange);
}
