import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { Delta, ExternalHost, Host } from "./types.ts";
import type { Journal } from "./store.ts";
import { historyDeltas, replayJournal } from "./compat-replay.ts";
import type { Links } from "./compat-links.ts";
import { CloudError } from "./connection.ts";

type Page = Parameters<ExternalHost["replay"]>[0];

function closedId(delta: Delta) {
  if (delta.kind === "input.provider" && "providerItemId" in delta)
    return typeof delta.providerItemId === "string" ? delta.providerItemId : undefined;
  if (
    (delta.kind === "item.textClose" || delta.kind === "item.close") &&
    "providerItemId" in delta.key
  )
    return delta.key.providerItemId;
  return undefined;
}

export function compatibilityHistory(
  bb: BbPluginApi,
  host: Host,
  links: Links,
  store: Journal,
  signal: AbortSignal,
) {
  const db = bb.storage.database();
  const ledger = replayJournal(db);
  const live = new Set<string>();
  const importing = new Map<string, Promise<number>>();
  const commit = db.transaction((thread: string, ids: string[]) => {
    ledger.remember(thread, ids);
    links.end(thread);
  });

  // emit() only queues a batch. Keep its IDs until BB confirms the turn so
  // that a reload between ingestion and checkpointing cannot duplicate it.
  async function confirm(threadId: string, afterSeq: number, ids: string[], waitMs: number) {
    const events = bb.sdk.threads.events;
    const end = await events.wait({ threadId, afterSeq, type: "turn/completed", waitMs, signal });
    if (!end && !waitMs) {
      const started = await events.list({
        threadId,
        afterSeq,
        types: ["turn/started"],
        limit: 1,
        signal,
      });
      if (!started.length) {
        links.end(threadId);
        return;
      }
    }
    if (end?.type !== "turn/completed" || end.data.status !== "completed")
      throw new CloudError("BB hasn’t confirmed the imported messages yet.");
    // A later turn may have ended while BB was restarting. Only accept
    // the batch once BB has actually stored each imported item.
    let stored = 0;
    let cursor = afterSeq;
    while (stored < ids.length) {
      const page = await events.list({
        threadId,
        afterSeq: cursor,
        beforeSeq: end.seq,
        types: ["item/completed"],
        order: "asc",
        limit: 100,
        signal,
      });
      const last = page.at(-1);
      if (!last || last.seq <= cursor || last.seq >= end.seq)
        throw new CloudError("BB hasn’t stored all imported messages yet.");
      cursor = last.seq;
      stored += page.length;
    }
    signal.throwIfAborted();
    commit(threadId, ids);
  }

  async function write({ threadId, entries, providerThreadId }: Page) {
    signal.throwIfAborted();
    const pending = links.pending(threadId);
    if (pending) await confirm(threadId, pending.after_seq, pending.ids, 0);
    const fresh = ledger.unseen(threadId, entries);
    if (!fresh.length) return 0;
    const { threads } = bb.sdk;
    const [last] = await threads.events.list({ threadId, order: "desc", limit: 1, signal });
    const row = store.get(providerThreadId);
    if (!row || row.threadId !== threadId || row.access !== "eligible")
      throw new CloudError("This Devin session is no longer synced.");
    if (live.has(threadId))
      throw new CloudError("Waiting for the current turn to end before importing history.");
    const after = last?.seq ?? 0;
    const ids = fresh.map((entry) => entry.id);
    const deltas = historyDeltas(fresh);
    signal.throwIfAborted();
    links.begin(threadId, after, ids);
    host.emit(threadId, deltas);
    await confirm(threadId, after, ids, 10000);
    if (!row.hydratedThrough && !store.connection()?.through_ms)
      await threads.markRead({ threadId, signal });
    return fresh.length;
  }

  return {
    busy(threadId: string) {
      return importing.has(threadId);
    },
    async replay(page: Page) {
      const task = (importing.get(page.threadId) ?? Promise.resolve()).then(() => write(page));
      importing.set(page.threadId, task);
      try {
        return await task;
      } finally {
        if (importing.get(page.threadId) === task) importing.delete(page.threadId);
      }
    },
    emit(threadId: string, deltas: readonly Delta[]) {
      if (signal.aborted) return;
      host.emit(threadId, deltas);
      for (const delta of deltas) {
        if (delta.kind === "turn.open") live.add(threadId);
        if (delta.kind === "turn.boundary") live.delete(threadId);
      }
      const ids = deltas.map(closedId).filter((id): id is string => !!id);
      if (ids.length) ledger.remember(threadId, ids);
    },
  };
}
