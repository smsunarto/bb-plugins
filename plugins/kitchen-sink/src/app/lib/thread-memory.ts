/**
 * How many rows a thread's surface last had, kept across reloads, so that its
 * place can be held while it loads. Threads that had none are not kept.
 */
const MAX_THREADS = 200;

type Surface = "dev-servers" | "header-bar";
type Entry = [threadId: string, count: number];

const keyOf = (surface: Surface) => `kitchen-sink:${surface}`;

function read(surface: Surface): Entry[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(keyOf(surface)) ?? "[]");
    return Array.isArray(stored) ? (stored as Entry[]) : [];
  } catch {
    return [];
  }
}

export function recallCount(surface: Surface, threadId: string): number {
  return read(surface).find(([id]) => id === threadId)?.[1] ?? 0;
}

export function rememberCount(surface: Surface, threadId: string, count: number): void {
  if (recallCount(surface, threadId) === count) return;
  const others = read(surface).filter(([id]) => id !== threadId);
  const next = count > 0 ? [...others, [threadId, count]] : others;
  try {
    localStorage.setItem(keyOf(surface), JSON.stringify(next.slice(-MAX_THREADS)));
  } catch {
    // Without storage a reload holds no place, as before.
  }
}
