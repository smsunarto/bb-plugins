/**
 * Whether threads own an open pull request, asked of Source Control. A thread's
 * own branch is not enough: a crew thread's worktree is often gone or moved on
 * by the time it finishes, so the pull requests its last reply names count too.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { PullRequestRef } from "./last-reply.ts";

const SOURCE_CONTROL = "source-control";
const RPC_TIMEOUT_MS = 5_000;
/** A refresh reads the checkout's machine and GitHub; a landed list, GitHub. */
const LIVE_READ_TIMEOUT_MS = 30_000;
/** Source Control's own limits per call. */
const WATCH_KEYS = 20;
const LISTED_PRS = 25;
/** Machines and GitHub are asked about this many threads at once. */
const REFRESHES_AT_ONCE = 5;

const watchesSchema = z.record(
  z.string(),
  z.object({ watches: z.array(z.object({ ended: z.boolean() })) }),
);

const statusSchema = z.record(
  z.string(),
  z.discriminatedUnion("state", [
    z.object({ state: z.literal("pending") }),
    z.object({ state: z.literal("none") }),
    z.object({
      state: z.literal("change"),
      forge: z.object({ state: z.enum(["unsupported", "failed", "read", "unread"]) }),
      pullRequest: z.object({ state: z.enum(["draft", "open", "merged", "closed"]) }).nullable(),
    }),
  ]),
);

const listedSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    landed: z.object({
      prs: z.array(z.object({ state: z.enum(["open", "merged", "closed"]) })),
    }),
  }),
  z.object({ ok: z.literal(false), message: z.string() }),
]);

function chunks<T>(items: readonly T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, i) =>
    items.slice(i * size, (i + 1) * size),
  );
}

/**
 * True when one of the threads watches a pull request, has one open on its
 * branch, or names an open one. Throws when Source Control isn't running or
 * can't say, so the caller can't take silence for "none".
 */
export async function ownsOpenPullRequest(
  bb: BbPluginApi,
  threadIds: readonly string[],
  named: readonly PullRequestRef[],
  signal?: AbortSignal,
): Promise<boolean> {
  const bounded = (ms: number) => {
    const timeout = AbortSignal.timeout(ms);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  };
  const call = <Output>(
    method: string,
    input: Parameters<typeof bb.sdk.plugins.callRpc>[0]["input"],
    outputSchema: z.ZodType<Output>,
    timeoutMs = RPC_TIMEOUT_MS,
  ) =>
    bb.sdk.plugins.callRpc({
      pluginId: SOURCE_CONTROL,
      method,
      input,
      outputSchema,
      signal: bounded(timeoutMs),
    });

  for (const keys of chunks(threadIds, WATCH_KEYS)) {
    const rows = await call("prWatches", { keys }, watchesSchema);
    for (const key of keys) {
      const row = rows[key];
      if (!row) throw new Error(`Source Control did not say what ${key} watches`);
      if (row.watches.some((watch) => !watch.ended)) return true;
    }
  }

  // The stored rows can be older than the idle wait, so read each again first.
  for (const batch of chunks(threadIds, REFRESHES_AT_ONCE)) {
    await Promise.all(
      batch.map((threadId) =>
        call(
          "refreshThread",
          { threadId },
          z.object({ ok: z.literal(true) }),
          LIVE_READ_TIMEOUT_MS,
        ),
      ),
    );
  }
  const rows = await call("statusForThread", { keys: [...threadIds] }, statusSchema);
  for (const threadId of threadIds) {
    const row = rows[threadId];
    if (row?.state === "none") continue;
    if (row?.state !== "change" || row.forge.state === "unread" || row.forge.state === "failed")
      throw new Error(`Source Control could not read ${threadId}'s pull request`);
    if (row.pullRequest?.state === "open" || row.pullRequest?.state === "draft") return true;
  }

  for (const prs of chunks(named, LISTED_PRS)) {
    const answer = await call(
      "landedCard",
      { account: null, threadId: threadIds[0]!, prs: prs.map((ref) => ({ ...ref })), commits: [] },
      listedSchema,
      LIVE_READ_TIMEOUT_MS,
    );
    if (!answer.ok) throw new Error(answer.message);
    if (answer.landed.prs.length !== prs.length)
      throw new Error("Source Control left out a pull request a reply names");
    if (answer.landed.prs.some((pr) => pr.state === "open")) return true;
  }
  return false;
}
