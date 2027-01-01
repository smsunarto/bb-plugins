import { cloudMigration } from "../cloud/store.ts";
import { linkMigration } from "../cloud/compat-links.ts";
import { replayMigration } from "../cloud/compat-replay.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { DevinTarget } from "../../shared/devin.ts";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** An armed Cloud toggle older than this no longer applies. */
export const CLOUD_INTENT_TTL_MS = 10 * 60 * 1000;

/** Append-only (`bb.storage.migrate`): never edit or reorder a shipped entry. */
export const TARGET_MIGRATIONS = [
  `CREATE TABLE thread_target (
    thread_id TEXT PRIMARY KEY,
    target TEXT NOT NULL CHECK (target IN ('local', 'cloud'))
  )`,
  `CREATE TABLE cloud_intent (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    armed_at INTEGER NOT NULL
  )`,
  cloudMigration,
  linkMigration,
  replayMigration,
];

/**
 * Which Devin a thread runs on. The Cloud toggle arms a one-shot intent, and
 * the thread's first resolution (agent configuration or provider options)
 * claims it and pins its target for good, because a cloud session cannot move
 * to the local agent or back.
 *
 * The store is synchronous on purpose: `deriveProviderOptions` sits on the
 * turn-submit path and cannot await. The plugin's own SQLite handle is the one
 * synchronous storage bb offers, and it survives server restarts.
 */
export function createTargetStore(db: Database, now: () => number = Date.now) {
  const selectTarget = db.prepare("SELECT target FROM thread_target WHERE thread_id = ?");
  const insertTarget = db.prepare("INSERT INTO thread_target (thread_id, target) VALUES (?, ?)");
  const deleteTarget = db.prepare("DELETE FROM thread_target WHERE thread_id = ?");
  const selectIntent = db.prepare("SELECT armed_at FROM cloud_intent WHERE id = 1");
  const upsertIntent = db.prepare(
    "INSERT INTO cloud_intent (id, armed_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET armed_at = excluded.armed_at",
  );
  const deleteIntent = db.prepare("DELETE FROM cloud_intent WHERE id = 1");

  function target(threadId: string): DevinTarget | null {
    const row = selectTarget.get(threadId) as { target: DevinTarget } | undefined;
    return row?.target ?? null;
  }

  /** How long the armed intent has left, or null when it is not armed. */
  function cloudIntentRemainingMs(): number | null {
    const row = selectIntent.get() as { armed_at: number } | undefined;
    if (row === undefined) return null;
    const remaining = row.armed_at + CLOUD_INTENT_TTL_MS - now();
    if (remaining > 0) return remaining;
    deleteIntent.run();
    return null;
  }

  function cloudArmed(): boolean {
    return cloudIntentRemainingMs() !== null;
  }

  const claim = db.transaction((threadId: string): DevinTarget => {
    const pinned = target(threadId);
    if (pinned !== null) return pinned;
    const next: DevinTarget = cloudArmed() ? "cloud" : "local";
    deleteIntent.run();
    insertTarget.run(threadId, next);
    return next;
  });

  return {
    target,
    cloudArmed,
    cloudIntentRemainingMs,
    /** The thread's target, pinning it on first sight. */
    claim: (threadId: string): DevinTarget => claim(threadId),
    setCloudArmed(armed: boolean): void {
      if (armed) upsertIntent.run(now());
      else deleteIntent.run();
    },
    forget(threadId: string): void {
      deleteTarget.run(threadId);
    },
  };
}

export type TargetStore = ReturnType<typeof createTargetStore>;

/** What every RPC handler receives: the host plus the target store. */
export type TargetsContext = Readonly<{ bb: BbPluginApi; targets: TargetStore }>;

export function openTargetStore(bb: BbPluginApi): TargetStore {
  const db = bb.storage.database();
  bb.storage.migrate(db, TARGET_MIGRATIONS);
  return createTargetStore(db);
}
