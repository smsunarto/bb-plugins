/**
 * Whether a thread has an open pull request, asked of Source Control. Only a
 * read of the thread's checkout and of GitHub that succeeds now may say no:
 * everything else throws, so the caller can't take silence for "none".
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import * as z from "zod";

const RPC_TIMEOUT_MS = 5_000;
/** A refresh reads the checkout's machine and GitHub. */
const REFRESH_TIMEOUT_MS = 30_000;

const watchesSchema = z.record(
  z.string(),
  z.object({ watches: z.array(z.object({ ended: z.boolean() })) }),
);

const pullRequestSchema = z.object({ state: z.enum(["open", "merged", "closed"]) });
const facetSchema = <T extends z.ZodType>(value: T) =>
  z.object({ read: z.object({ value, at: z.number() }).nullable(), problem: z.unknown() });
const workspaceSchema = z.object({
  stacks: z.array(z.object({ branches: z.array(z.object({ name: z.string() })) })),
});
const changesSchema = z.record(
  z.string(),
  z.discriminatedUnion("state", [
    z.object({ state: z.enum(["pending", "none"]) }),
    z.object({
      state: z.literal("checkout"),
      /** Starts with `local:` when the branch can have no pull request on GitHub. */
      key: z.string().nullable(),
      branch: z.string().nullable(),
      local: facetSchema(workspaceSchema),
      forge: facetSchema(pullRequestSchema.nullable()),
    }),
  ]),
);

/** Runs one call, and stops waiting after `ms` or once `signal` aborts, whatever the call does. */
export async function within<T>(
  signal: AbortSignal,
  ms: number,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  bounded.throwIfAborted();
  return Promise.race([
    call(bounded),
    new Promise<never>((_, reject) => {
      bounded.addEventListener("abort", () => reject(bounded.reason), { once: true });
    }),
  ]);
}

function ask<Output>(
  bb: BbPluginApi,
  signal: AbortSignal,
  method: string,
  input: { keys: string[] } | { threadId: string },
  outputSchema: z.ZodType<Output>,
  ms = RPC_TIMEOUT_MS,
): Promise<Output> {
  return within(signal, ms, (bounded) =>
    bb.sdk.plugins.callRpc({
      pluginId: "source-control",
      method,
      input,
      outputSchema,
      signal: bounded,
    }),
  );
}

/** Whether the thread's agent watches a pull request. Reads Source Control's store only. */
export async function watchesPullRequest(bb: BbPluginApi, threadId: string, signal: AbortSignal) {
  const rows = await ask(bb, signal, "prWatches", { keys: [threadId] }, watchesSchema);
  const row = rows[threadId];
  if (!row) throw new Error(`Source Control did not say what ${threadId} watches`);
  return row.watches.some((watch) => !watch.ended);
}

export async function ownsOpenPullRequest(
  bb: BbPluginApi,
  threadId: string,
  now: () => number,
  signal: AbortSignal,
): Promise<boolean> {
  if (await watchesPullRequest(bb, threadId, signal)) return true;
  // A refresh that fails answers `ok` and leaves the last read in place, so
  // each read must be from after it was asked for.
  const askedAt = now();
  const ok = z.object({ ok: z.literal(true) });
  await ask(bb, signal, "refreshThread", { threadId }, ok, REFRESH_TIMEOUT_MS);
  const changes = await ask(bb, signal, "changeForThread", { keys: [threadId] }, changesSchema);
  const change = changes[threadId];
  if (change?.state === "none" && (await worksOutsideGit(bb, threadId, signal))) return false;
  if (change?.state !== "checkout")
    throw new Error(`Source Control has no checkout to read for ${threadId}`);
  const { key, branch, local, forge } = change;
  const isFresh = ({ read, problem }: { read: { at: number } | null; problem: unknown }) =>
    problem === null && read !== null && read.at >= askedAt;
  if (!isFresh(local) || !(key?.startsWith("local:") || isFresh(forge)))
    throw new Error(`Source Control could not read ${threadId}'s branch and pull request now`);
  if (forge.read?.value?.state === "open") return true;
  // The refresh reads the pull request of the thread's own branch only.
  const stacked = local.read?.value.stacks.flatMap(({ branches }) => branches) ?? [];
  if (stacked.some(({ name }) => name !== branch))
    throw new Error(`${threadId}'s checkout has other branches, whose pull requests weren't read`);
  return false;
}

/**
 * Whether bb gave the thread a folder that isn't a repository. A thread with no
 * environment may have had one: bb forgets an environment it deletes.
 */
async function worksOutsideGit(bb: BbPluginApi, threadId: string, signal: AbortSignal) {
  const thread = await within(signal, RPC_TIMEOUT_MS, (bounded) =>
    bb.sdk.threads.get({ threadId, include: "environment", signal: bounded }),
  );
  return "environment" in thread && thread.environment?.isGitRepo === false;
}
