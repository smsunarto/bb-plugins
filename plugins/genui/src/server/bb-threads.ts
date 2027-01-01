// Reads bb's threads whole: every page of a list, and a thread's replies.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, Option, Stream } from "effect";
import { attempt, type CallFailed } from "./bb";

type Sdk = BbPluginApi["sdk"];
type Threads = Sdk["threads"];
export type Thread = Awaited<ReturnType<Threads["list"]>>[number];

/** The most threads one list answers with. */
export const LIST_PAGE = 200;
/** The most replies bb's timeline reads at once, and how many its own page opens with, which it caches. */
const TIMELINE_PAGE = 100;
const LATEST_PAGE = 20;

type Cursor = { readonly anchorId: string; readonly anchorSeq: number };

export interface Reply {
  /** Its timeline row. */
  readonly id: string;
  readonly text: string;
  readonly createdAt: number;
}

/** Every thread `args` asks for, hidden ones included unless it says otherwise. */
export const listThreads = Effect.fnUntraced(function* (
  sdk: Sdk,
  args: Omit<Parameters<Threads["list"]>[0], "limit" | "offset" | "signal"> = {},
) {
  const threads: Thread[] = [];
  for (;;) {
    const page = yield* attempt((signal) =>
      sdk.threads.list({
        includeHidden: true,
        ...args,
        limit: LIST_PAGE,
        offset: threads.length,
        signal,
      }),
    );
    threads.push(...page);
    if (page.length < LIST_PAGE || threads.length === args.threadIds?.length) return threads;
  }
});

/** Whether a read failed because the thread is deleted. */
export const isGone = ({ code }: CallFailed): boolean => code === 404;

/** When a thread's latest event was, or 0 when it has none or bb can't say. */
export const latestEventAt = (sdk: Sdk, threadId: string): Effect.Effect<number> =>
  attempt((signal) =>
    sdk.threads.events.list({ threadId, order: "desc", limit: "1", signal }),
  ).pipe(
    Effect.map(([latest]) => latest?.createdAt ?? 0),
    Effect.orElseSucceed(() => 0),
  );

/** A thread's replies, newest first. `few` when the caller expects to stop soon. */
export const newestReplies = (
  sdk: Sdk,
  threadId: string,
  few: boolean,
): Stream.Stream<Reply, CallFailed> =>
  // Each page starts where the one before it ended.
  Stream.paginate(null as Cursor | null, (before) =>
    attempt((signal) =>
      sdk.threads.timeline({
        threadId,
        segmentLimit: few && before === null ? LATEST_PAGE : TIMELINE_PAGE,
        deferContent: true,
        ...(before === null
          ? {}
          : { beforeAnchorId: before.anchorId, beforeAnchorSeq: before.anchorSeq }),
        signal,
      }),
    ).pipe(
      Effect.map(({ rows, timelinePage: { olderCursor: older } }) => {
        const replies = rows.flatMap((row) =>
          row.kind === "conversation" && row.role === "assistant"
            ? [{ id: row.id, text: row.text, createdAt: row.createdAt }]
            : [],
        );
        const next = older === null || older.anchorId === before?.anchorId ? null : older;
        return [replies.reverse(), Option.fromNullOr(next)] as const;
      }),
    ),
  );
