// Reads bb's threads whole: every page of a list, and a thread's replies.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Threads = BbPluginApi["sdk"]["threads"];
export type Thread = Awaited<ReturnType<Threads["list"]>>[number];

/** The most threads one list answers with. */
export const LIST_PAGE = 200;
/** The most replies bb's timeline reads at once, and how many its own page opens with, which it caches. */
const TIMELINE_PAGE = 100;
const LATEST_PAGE = 20;

type Cursor = { readonly anchorId: string; readonly anchorSeq: number } | null;

export interface Reply {
  /** Its timeline row. */
  readonly id: string;
  readonly text: string;
  readonly createdAt: number;
}

/** Every thread `args` asks for, hidden ones included unless it says otherwise. */
export async function listThreads(
  sdk: BbPluginApi["sdk"],
  args: Omit<Parameters<Threads["list"]>[0], "limit" | "offset"> = {},
): Promise<Thread[]> {
  const threads: Thread[] = [];
  for (;;) {
    const page = await sdk.threads.list({
      includeHidden: true,
      ...args,
      limit: LIST_PAGE,
      offset: threads.length,
    });
    threads.push(...page);
    if (page.length < LIST_PAGE || threads.length === args.threadIds?.length) return threads;
  }
}

/** Whether a read failed because the thread is deleted. */
export function isGone(error: unknown): boolean {
  return error instanceof Error && "status" in error && error.status === 404;
}

/** A thread's replies, newest first. `few` when the caller expects to stop soon. */
export async function* newestReplies(
  sdk: BbPluginApi["sdk"],
  threadId: string,
  few: boolean,
): AsyncGenerator<Reply, void, void> {
  let before: Cursor = null;
  for (;;) {
    // Each page starts where the one before it ended.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const page: Awaited<ReturnType<typeof sdk.threads.timeline>> = await sdk.threads.timeline({
      threadId,
      segmentLimit: few && before === null ? LATEST_PAGE : TIMELINE_PAGE,
      deferContent: true,
      ...(before === null
        ? {}
        : { beforeAnchorId: before.anchorId, beforeAnchorSeq: before.anchorSeq }),
    });
    for (const row of [...page.rows].reverse()) {
      if (row.kind === "conversation" && row.role === "assistant") {
        yield { id: row.id, text: row.text, createdAt: row.createdAt };
      }
    }
    const older: Cursor = page.timelinePage.olderCursor;
    if (older === null || older.anchorId === before?.anchorId) return;
    before = older;
  }
}
