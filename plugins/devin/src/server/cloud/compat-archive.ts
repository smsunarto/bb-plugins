import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { cloudThread } from "./compat-binding.ts";
import { CloudError } from "./connection.ts";
import { identity, type Binding, type Journal } from "./store.ts";
import type { CloudSync } from "./sync.ts";
import type { ExternalHost } from "./types.ts";

type Reflection = Parameters<ExternalHost["reflect"]>[0];

export function compatibilityArchive(
  bb: BbPluginApi,
  store: Journal,
  current: () => CloudSync,
  signal: AbortSignal,
) {
  const projecting = new Map<string, boolean>();
  const pending = new Map<string, Promise<void>>();
  const closing = new Set<string>();

  function desired(row: Binding) {
    return row.archived || row.access === "assigned-away" || current().archives.held(row.id);
  }

  async function reflect({
    threadId,
    providerThreadId,
    archived,
    title,
    previousTitle,
  }: Reflection) {
    const { threads } = bb.sdk;
    const thread = await cloudThread(bb, threadId);
    signal.throwIfAborted();
    if (title && title !== thread.title && thread.title === previousTitle)
      await threads.update({ threadId, title });
    if ((thread.archivedAt !== null) === archived) return;
    if (archived) {
      const cascade = await threads.experimental_listCascade({
        threadIds: [threadId],
        action: "archive",
        signal,
      });
      if (cascade.threads.some((r) => r.cascadeThreadIds.some((id) => id !== threadId)))
        throw new CloudError("Move child BB threads out of this thread before archiving.");
    }
    signal.throwIfAborted();
    const row = store.get(providerThreadId);
    if (row?.threadId !== threadId || desired(row) !== archived) return;
    projecting.set(threadId, archived);
    try {
      if (archived) await threads.archive({ threadId, signal });
      else await threads.unarchive({ threadId, signal });
    } finally {
      projecting.delete(threadId);
    }
  }

  async function apply(threadId: string, archived: boolean, expected?: number | null) {
    signal.throwIfAborted();
    if (expected !== undefined && (await cloudThread(bb, threadId)).archivedAt !== expected) return;
    signal.throwIfAborted();
    const row = store.forThread(threadId);
    if (!row || row.access === "revoked" || desired(row) === archived) return;
    const sync = current();
    try {
      if (archived) await sync.archives.settle(identity(row));
      else await sync.archives.reopen(identity(row));
    } catch (error) {
      if (signal.aborted) return;
      const latest = store.forThread(threadId);
      if (!latest || latest.access === "revoked") return;
      sync.warn(
        row.id,
        error instanceof CloudError ? error.message : "Devin could not confirm the archive change.",
      );
      await reflect({ ...identity(latest), archived: desired(latest) });
    }
  }

  return {
    reflect,
    busy(threadId: string) {
      return closing.has(threadId) || projecting.get(threadId) === true || pending.has(threadId);
    },
    async revoke({ threadId }: { threadId: string }) {
      closing.add(threadId);
      try {
        await cloudThread(bb, threadId);
        signal.throwIfAborted();
        await bb.sdk.threads.delete({ threadId, childThreadsConfirmed: false });
      } finally {
        closing.delete(threadId);
      }
    },
    // Only an observed change away from the stored projection is a local
    // request. In particular, reassignment never sleeps a teammate's work.
    async change(threadId: string, archivedAt: number | null) {
      const archived = archivedAt !== null;
      if (projecting.get(threadId) === archived || closing.has(threadId) || signal.aborted) return;
      const prior = pending.get(threadId);
      const next = (prior ?? Promise.resolve())
        .catch(() => {})
        .then(() => apply(threadId, archived, prior ? undefined : archivedAt));
      pending.set(threadId, next);
      try {
        await next;
      } finally {
        if (pending.get(threadId) === next) pending.delete(threadId);
      }
    },
  };
}
