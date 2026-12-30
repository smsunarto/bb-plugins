// A thread's replies as bb's timeline has them, newest first. Shared by the
// count of component use and by what a fork may show.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

/** The most bb's timeline reads at once. */
const TIMELINE_PAGE = 100;

type Cursor = { readonly anchorId: string; readonly anchorSeq: number } | null;

export interface Reply {
  /** Its timeline row. */
  readonly id: string;
  readonly text: string;
  readonly createdAt: number;
}

/** Whether a read failed because the thread is deleted. */
export function isGone(error: unknown): boolean {
  return error instanceof Error && "status" in error && error.status === 404;
}

export async function* newestReplies(
  sdk: BbPluginApi["sdk"],
  threadId: string,
): AsyncGenerator<Reply, void, void> {
  let before: Cursor = null;
  for (;;) {
    // Each page starts where the one before it ended.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const page: Awaited<ReturnType<typeof sdk.threads.timeline>> = await sdk.threads.timeline({
      threadId,
      segmentLimit: TIMELINE_PAGE,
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
