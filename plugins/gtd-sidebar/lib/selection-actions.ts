/**
 * What the selection's menu runs on several threads at once. Each function
 * answers with the threads it left as they were, read back from bb where the
 * call itself doesn't say.
 */

/** What one bb read by id takes. */
const IDS_PER_READ = 200;

export interface LeftAlone {
  /** Unchanged, so they stay selected. */
  kept: readonly string[];
  /** Those of `kept` that are known to have failed, for the message. */
  failed: readonly string[];
  error?: unknown;
}

/** The parts of bb's thread SDK a selection reads back with. */
export interface ThreadReads {
  list(args: {
    threadIds: readonly string[];
    archived: true;
    includeHidden: true;
    limit: number;
  }): Promise<readonly { id: string }[]>;
  experimental_listCascade(args: { threadIds: readonly string[]; action: "archive" }): Promise<{
    threads: readonly { cascadeThreadIds: readonly string[] }[];
  }>;
  experimental_listDescendants(args: { threadIds: readonly string[] }): Promise<{
    threads: readonly { threadId: string }[];
  }>;
}

/** How many writes run at once: a selection can hold hundreds of threads. */
const WRITES_AT_ONCE = 8;

/** Runs `write` on each thread, all of them whatever fails. */
export async function forEachThread(
  threadIds: readonly string[],
  write: (threadId: string) => Promise<unknown>,
  order: "together" | "in turn" = "together",
): Promise<LeftAlone> {
  const failed = new Set<string>();
  let error: unknown;
  const attempt = async (threadId: string) => {
    try {
      await write(threadId);
    } catch (reason) {
      failed.add(threadId);
      error ??= reason;
    }
  };
  // The lanes share one iterator, so each takes the next thread when it is free.
  const queue = threadIds.values();
  const lane = async () => {
    for (const threadId of queue) await attempt(threadId);
  };
  await Promise.all(Array.from({ length: order === "together" ? WRITES_AT_ONCE : 1 }, lane));
  const left = threadIds.filter((id) => failed.has(id));
  return { kept: left, failed: left, error };
}

/** The rows bb answers for `threadIds`; null when it can't be read. */
async function readAll<Row>(
  threadIds: readonly string[],
  read: (threadIds: readonly string[]) => Promise<readonly Row[]>,
): Promise<Row[] | null> {
  const rows: Row[] = [];
  try {
    for (let at = 0; at < threadIds.length; at += IDS_PER_READ) {
      rows.push(...(await read(threadIds.slice(at, at + IDS_PER_READ))));
    }
    return rows;
  } catch {
    return null;
  }
}

/**
 * Archives through bb's own flow (`request`): one question, one Undo. The flow
 * ends the same way whether it ran, failed or was cancelled, so bb's archive
 * then says which threads moved. When none did and bb may have asked first, it
 * may have been cancelled: nothing is called a failure.
 */
export async function settleAll(
  threads: ThreadReads,
  threadIds: readonly string[],
  request: () => Promise<void>,
): Promise<LeftAlone> {
  await request();
  const archived = await readAll(threadIds, (ids) =>
    threads.list({ threadIds: ids, archived: true, includeHidden: true, limit: IDS_PER_READ }),
  );
  if (archived === null) return { kept: threadIds, failed: [] };
  const done = new Set(archived.map(({ id }) => id));
  const kept = threadIds.filter((id) => !done.has(id));
  if (kept.length < threadIds.length) return { kept, failed: kept };
  const cascade = await readAll(
    threadIds,
    async (ids) =>
      (await threads.experimental_listCascade({ threadIds: ids, action: "archive" })).threads,
  );
  const selected = new Set(threadIds);
  const mayHaveAsked =
    cascade === null ||
    cascade.some(({ cascadeThreadIds }) => cascadeThreadIds.some((id) => !selected.has(id)));
  return { kept, failed: mayHaveAsked ? [] : kept };
}

/**
 * Deletes through bb's own flow, which always asks. A total failure keeps bb's
 * dialog open on its error, so only a part of the threads left behind is one here.
 */
export async function deleteAll(
  threads: ThreadReads,
  threadIds: readonly string[],
  request: () => Promise<void>,
): Promise<LeftAlone> {
  await request();
  const left = await readAll(
    threadIds,
    async (ids) => (await threads.experimental_listDescendants({ threadIds: ids })).threads,
  );
  if (left === null) return { kept: threadIds, failed: [] };
  const exists = new Set(left.map(({ threadId }) => threadId));
  const kept = threadIds.filter((id) => exists.has(id));
  return { kept, failed: kept.length < threadIds.length ? kept : [] };
}

export function threadCount(count: number): string {
  return count === 1 ? "1 thread" : `${count} threads`;
}

/** How many failed threads a message names; all of them stay selected. */
const NAMED = 5;

/** The failed threads as a message has them: what went wrong with, and their names. */
export function describeFailed(
  titles: readonly string[],
  reason: string | undefined,
): { what: string; description: string | undefined } {
  if (titles.length === 1) return { what: `“${titles[0]!}”`, description: reason };
  const names = titles.slice(0, NAMED).map((title) => `“${title}”`);
  if (titles.length > NAMED) names.push(`and ${titles.length - NAMED} more`);
  return {
    what: threadCount(titles.length),
    description: [names.join(", "), reason].filter((part) => part !== undefined).join(". "),
  };
}
