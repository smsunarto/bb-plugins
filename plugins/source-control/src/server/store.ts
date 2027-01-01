/**
 * Last-good facets and thread placements in the plugin's SQLite database,
 * so every client, a phone included, gets "Read 12 min ago" even after a
 * restart. Facets are normalized by their source: a checkout's local facet
 * by (host, path), a forge facet by ChangeKey, so two threads or two hosts
 * on one branch share one pull request read.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  EMPTY_FACET,
  changeKeyForBranch,
  checksValueSchema,
  facetSchema,
  forgeValueSchema,
  isDefaultBranch,
  placementSchema,
  problemSchema,
  workspaceValueSchema,
  type ChecksValue,
  type Facet,
  type ForgeValue,
  type Placement,
  type Problem,
  type WorkspaceValue,
} from "../core/change.ts";
import { changeKeySchema, sameRepo, type ChangeKey, type Repo } from "../core/ids.ts";
import { guideSchema, guideStateSchema, type Viewed } from "../core/guide.ts";
import {
  batchSchema,
  DEFAULT_TRAY,
  draftSchema,
  forgeThreadSchema,
  traySchema,
  type Batch,
  type Tray,
  reviewItemSchema,
  type Draft,
  type ForgeThread,
  type ReviewItem,
} from "../core/items.ts";
import { parseChangeKey, sourceRowsSchema, type SourceRows } from "../core/review.ts";
import { revisionSummarySchema, type RevisionSummary } from "../core/stack-summary.ts";
import type { ForgeHost } from "./forge-sites.ts";
import { boundedCache } from "./bounded-cache.ts";
import { DID_NOTHING, didSchema } from "./thread-did.ts";

/** Where a thread's Change comes from, or why it has none. */
export type ThreadPlacement =
  | {
      state: "none";
      reason: string;
      /** bb is still setting the environment up: it will have a checkout. */
      preparing?: true | undefined;
    }
  | {
      state: "checkout";
      placement: Placement;
      /**
       * Whether other threads can work in this checkout, as bb did not make
       * it for one of them. Absent until bb is asked again on rows from
       * before this was kept.
       */
      shared?: boolean | undefined;
    };

/** bb is still setting the thread's environment up. */
export const isPreparing = (where: ThreadPlacement | null): boolean =>
  where?.state === "none" && where.preparing === true;

/** bb was not asked yet where the thread works, or was still setting that up: ask it again. */
export const notPlacedYet = (where: ThreadPlacement | null): boolean =>
  where === null || isPreparing(where);

const ownBranchSchema = z.object({ hostId: z.string(), path: z.string(), branch: z.string() });
const threadWorkSchema = z.object({
  /** What it did, as far as its log was read. */
  did: didSchema.default(DID_NOTHING),
  /** Its log holds more than was read so far. */
  behind: z.boolean().default(false),
  /** Branches of shared checkouts once matched to what it did: they stay its own. */
  own: z.array(ownBranchSchema).default([]),
  /** PR identities confirmed at handoff, in merge order. */
  deliveries: z.array(z.string()).optional(),
  /** Branch and revision the parent sent to a Create PR child. */
  publishing: z.array(z.string()).optional(),
  /** It showed a shared checkout before bb asked whose work was there, so a Change it remembers may be another's. */
  early: z.boolean().default(false),
});
/** What a thread did, and `seq`, the last event of its log that says so: null before the first read. */
export type ThreadWork = z.infer<typeof threadWorkSchema> & { seq: number | null };

const threadPlacementSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("none"),
      reason: z.string(),
      preparing: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal("checkout"),
      placement: placementSchema,
      shared: z.boolean().optional(),
    })
    .strict(),
]);
const localFacetSchema = facetSchema(workspaceValueSchema);
const forgeFacetSchema = facetSchema(forgeValueSchema);
const checksFacetSchema = facetSchema(checksValueSchema);
const threadsFacetSchema = facetSchema(z.array(forgeThreadSchema));

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/**
 * What a checkout's last answer found in place of a branch a thread could
 * work on: no repository, no branch checked out, or a branch GitButler left.
 */
const checkoutGoneSchema = z.enum(["not-git", "detached", "gitbutler"]);
export type CheckoutGone = z.infer<typeof checkoutGoneSchema>;

/** Why a thread on a machine bb removed has no checkout. */
export const HOST_REMOVED = "This thread's machine was removed from bb.";

// GitHub keys are gh:owner/repo:headOwner:branch. Git branches cannot contain a colon.
const FORGE_GITHUB_KEY = "substr(change_key, 1, 3) = 'gh:'";
const FORGE_HEAD_AND_BRANCH = "substr(change_key, 4 + instr(substr(change_key, 4), ':'))";
const FORGE_BRANCH = `substr(${FORGE_HEAD_AND_BRANCH}, instr(${FORGE_HEAD_AND_BRANCH}, ':') + 1)`;

/** Numbered and never edited once landed: append only. */
export const MIGRATIONS = [
  `CREATE TABLE thread_placement (thread_id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL)`,
  `CREATE TABLE local_facet (host_id TEXT NOT NULL, path TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (host_id, path))`,
  `CREATE TABLE forge_facet (change_key TEXT PRIMARY KEY, json TEXT NOT NULL)`,
  // Phase 2: the local facet became the workspace shape; earlier rows no longer parse.
  `DELETE FROM local_facet`,
  `CREATE TABLE thread_checkout (thread_id TEXT PRIMARY KEY, host_id TEXT NOT NULL, path TEXT NOT NULL)`,
  `CREATE INDEX thread_checkout_by_checkout ON thread_checkout (host_id, path)`,
  `CREATE TABLE checkout_read_as (host_id TEXT NOT NULL, path TEXT NOT NULL, read_as TEXT NOT NULL, PRIMARY KEY (host_id, path))`,
  `CREATE TABLE thread_branch (thread_id TEXT PRIMARY KEY, branch TEXT)`,
  // Phase 3: pull requests gained approvals; earlier rows no longer parse.
  `DELETE FROM forge_facet`,
  `CREATE TABLE checks_facet (change_key TEXT PRIMARY KEY, json TEXT NOT NULL)`,
  // Phase 4: pull requests gained mergeable and diff stats.
  `DELETE FROM forge_facet`,
  `CREATE TABLE inbox_facet (login TEXT PRIMARY KEY, json TEXT NOT NULL)`,
  // Phase 5: review items, drafts and the reader's selection, by ChangeKey.
  `CREATE TABLE threads_facet (change_key TEXT PRIMARY KEY, json TEXT NOT NULL)`,
  `CREATE TABLE review_run (thread_id TEXT PRIMARY KEY, change_key TEXT NOT NULL, started_at INTEGER NOT NULL, json TEXT NOT NULL)`,
  `CREATE INDEX review_run_by_change ON review_run (change_key, started_at)`,
  `CREATE TABLE finding (change_key TEXT NOT NULL, id TEXT NOT NULL, thread_id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (change_key, id))`,
  `CREATE INDEX finding_by_thread ON finding (thread_id)`,
  `CREATE TABLE draft (change_key TEXT NOT NULL, id TEXT NOT NULL, created_at INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (change_key, id))`,
  `CREATE TABLE selection (change_key TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (change_key, item_id))`,
  // Phase 5B: dismissed findings, batches and the send tray.
  `CREATE TABLE dismissed (change_key TEXT NOT NULL, item_id TEXT NOT NULL, PRIMARY KEY (change_key, item_id))`,
  `CREATE TABLE batch (id TEXT PRIMARY KEY, change_key TEXT NOT NULL, created_at INTEGER NOT NULL, json TEXT NOT NULL, payload TEXT NOT NULL)`,
  `CREATE INDEX batch_by_change ON batch (change_key, created_at)`,
  `CREATE TABLE tray (change_key TEXT PRIMARY KEY, json TEXT NOT NULL)`,
  // Phase 6: the guide per Change, viewed marks by blob, and who "You" is per repository.
  `CREATE TABLE guide (change_key TEXT PRIMARY KEY, state TEXT NOT NULL, thread_id TEXT, queued_at INTEGER NOT NULL, json TEXT NOT NULL)`,
  `CREATE INDEX guide_by_thread ON guide (thread_id)`,
  `CREATE INDEX guide_by_state ON guide (state, queued_at)`,
  `CREATE TABLE viewed (change_key TEXT NOT NULL, path TEXT NOT NULL, blob TEXT NOT NULL, PRIMARY KEY (change_key, path, blob))`,
  `CREATE TABLE viewer (repo TEXT PRIMARY KEY, login TEXT NOT NULL)`,
  // Phase 7: the one Ask thread per Change.
  `CREATE TABLE ask_thread (change_key TEXT PRIMARY KEY, thread_id TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  // Phase 8: pull request watches, landed work a thread still waits on, and pinned pull requests.
  `CREATE TABLE pr_watch (thread_id TEXT NOT NULL, pr_key TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (thread_id, pr_key))`,
  `CREATE INDEX pr_watch_by_pr ON pr_watch (pr_key)`,
  `CREATE TABLE landed_track (thread_id TEXT PRIMARY KEY, json TEXT NOT NULL)`,
  `CREATE TABLE pin (pr_key TEXT PRIMARY KEY, json TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  // An old `::code-review{branch=…}` card names a GitButler branch id; this is its Change.
  `CREATE TABLE legacy_branch (branch_id TEXT PRIMARY KEY, change_key TEXT NOT NULL)`,
  // Pins left the Changes list: drop them, and the mark they left on cached inbox rows,
  // which no longer parse with it. JSON escapes quotes inside strings, so only the key matches.
  `DROP TABLE IF EXISTS pin`,
  `UPDATE inbox_facet SET json = replace(json, ',"pinned":true', '') WHERE instr(json, ',"pinned":true') > 0`,
  // The last Change each thread was read on, kept after its checkout goes so its pull request still shows.
  `CREATE TABLE thread_change (thread_id TEXT PRIMARY KEY, change_key TEXT NOT NULL)`,
  // The Change's host is kept with it, so its pull request is read where a gh login is. Rows a
  // branch-only recovery wrote may name another repository's Change and cannot be told apart: they go.
  `DROP TABLE thread_change`,
  `CREATE TABLE thread_change (thread_id TEXT PRIMARY KEY, change_key TEXT NOT NULL, host_id TEXT NOT NULL, host_name TEXT NOT NULL)`,
  `CREATE INDEX forge_facet_by_branch ON forge_facet (${FORGE_BRANCH}, change_key) WHERE ${FORGE_GITHUB_KEY}`,
  `ALTER TABLE thread_change ADD COLUMN inferred INTEGER NOT NULL DEFAULT 0`,
  // An observed Change always has a thread_branch row, even after a detached read.
  `UPDATE thread_change SET inferred = 1
   WHERE NOT EXISTS (SELECT 1 FROM thread_branch WHERE thread_branch.thread_id = thread_change.thread_id)`,
  // A legacy null branch cannot establish that the remembered key was observed.
  `UPDATE thread_change SET inferred = 1
   WHERE thread_id IN (SELECT thread_id FROM thread_branch WHERE branch IS NULL)`,
  // Index batches by recipient thread so thread status updates never full-scan the batch table.
  `CREATE INDEX batch_by_thread ON batch (json_extract(json, '$.threadId')) WHERE json_extract(json, '$.threadId') IS NOT NULL`,
  // Cached immutable per-revision file category breakdown and blob list for stack-wide progress.
  `CREATE TABLE revision_summary (base TEXT NOT NULL, head TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (base, head))`,
  // Review with bb was removed: drop its run table and stored bb findings, selections, and dismissals.
  `DROP TABLE IF EXISTS review_run`,
  `DELETE FROM finding WHERE json_extract(json, '$.origin.kind') = 'bb'`,
  `DELETE FROM selection WHERE item_id LIKE 'bb:%'`,
  `DELETE FROM dismissed WHERE item_id LIKE 'bb:%'`,
  // Why a checkout has no branch to show, kept so a restart knows it before the machine answers.
  `ALTER TABLE local_facet ADD COLUMN gone TEXT`,
  // Reads stored on a leftover GitButler branch say so too. JSON escapes quotes inside strings, so only the key matches.
  `UPDATE local_facet SET gone = 'gitbutler', json = '{"read":null,"problem":null}'
   WHERE instr(json, '"checkedOut":"gitbutler/') > 0`,
  // Whose work a shared checkout holds. bb's own worktrees are never shared; bb is asked about the rest.
  `CREATE TABLE thread_work (thread_id TEXT PRIMARY KEY, seq INTEGER, json TEXT NOT NULL)`,
  `UPDATE thread_placement SET json = json_set(json, '$.shared', json('false'))
   WHERE instr(json_extract(json, '$.placement.path'), '/plugins/environment-git-worktree/host-data/worktrees/') > 0`,
  `INSERT INTO thread_work (thread_id, json) SELECT thread_id, '{"early":true}' FROM thread_placement
   WHERE json_extract(json, '$.state') = 'checkout' AND json_extract(json, '$.shared') IS NULL`,
];

export type Store = ReturnType<typeof openStore>;

/** Whether a facet now says something else than before. When it was read is not news: a client shows it only beside a problem. */
function sameFacet<T>(before: Facet<T>, after: Facet<T>): boolean {
  return (
    JSON.stringify([before.read?.value ?? null, before.read === null, before.problem]) ===
    JSON.stringify([after.read?.value ?? null, after.read === null, after.problem])
  );
}

/** A stored row in its schema, or null when it no longer parses (written by an older shape). */
function parsed<T>(schema: z.ZodType<T>, json: string): T | null {
  try {
    const result = schema.safeParse(JSON.parse(json));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** Checkout reads kept parsed in memory; a read can run to tens of kilobytes. */
export const LOCAL_CACHE_MAX = 500;
/** Pull request, checks and placement rows kept parsed in memory. */
export const FACET_CACHE_MAX = 4_000;
/** Unchanged facet reads skip re-writing SQLite while the persisted timestamp is this fresh. */
const PERSIST_TIMESTAMP_MS = 60_000;

/** Dismissed findings, batches with what they carry, and the send tray. */
function sendingTables(
  db: Database,
  rows: <T>(schema: z.ZodType<T>, list: { json: string }[]) => T[],
  putItems: (key: ChangeKey, items: readonly ReviewItem[]) => void,
) {
  const dismissedOf = db.prepare<[string], { item_id: string }>(
    `SELECT item_id FROM dismissed WHERE change_key = ?`,
  );
  const dismiss = db.prepare(
    `INSERT INTO dismissed (change_key, item_id) VALUES (?, ?) ON CONFLICT DO NOTHING`,
  );
  const unselect = db.prepare(`DELETE FROM selection WHERE change_key = ? AND item_id = ?`);
  const getBatch = db.prepare<[string], { change_key: string; json: string; payload: string }>(
    `SELECT change_key, json, payload FROM batch WHERE id = ?`,
  );
  const insertBatch = db.prepare(
    `INSERT INTO batch (id, change_key, created_at, json, payload) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`,
  );
  const updateBatch = db.prepare(`UPDATE batch SET json = ? WHERE id = ?`);
  const batchesOf = db.prepare<[string], { json: string }>(
    `SELECT json FROM batch WHERE change_key = ? ORDER BY created_at DESC, id LIMIT 20`,
  );
  const batchesByThread = db.prepare<[string], { change_key: string }>(
    `SELECT DISTINCT change_key FROM batch WHERE json_extract(json, '$.threadId') = ?`,
  );
  const allBatchThreads = db.prepare<[], { thread_id: string }>(
    `SELECT DISTINCT json_extract(json, '$.threadId') AS thread_id FROM batch WHERE json_extract(json, '$.threadId') IS NOT NULL`,
  );
  const sendingBatchRows = db.prepare<[], { change_key: string; json: string }>(
    `SELECT change_key, json FROM batch WHERE json_extract(json, '$.state') = 'sending'`,
  );
  let knownBatchThreads: Set<string> | null = null;
  const ensureBatchThreads = (): Set<string> => {
    knownBatchThreads ??= new Set(allBatchThreads.all().map((row) => row.thread_id));
    return knownBatchThreads;
  };
  const trackBatchThread = (batch: Batch) => {
    if (knownBatchThreads && batch.threadId) knownBatchThreads.add(batch.threadId);
  };
  const getTray = db.prepare<[string], { json: string }>(
    `SELECT json FROM tray WHERE change_key = ?`,
  );
  const putTray = db.prepare(
    `INSERT INTO tray (change_key, json) VALUES (?, ?) ON CONFLICT (change_key) DO UPDATE SET json = excluded.json`,
  );
  const dropDraft = db.prepare(`DELETE FROM draft WHERE change_key = ? AND id = ?`);

  const tray = (key: ChangeKey): Tray => {
    const row = getTray.get(key);
    return (row && parsed(traySchema, row.json)) ?? DEFAULT_TRAY;
  };
  return {
    dismissed: (key: ChangeKey): Set<string> =>
      new Set(dismissedOf.all(key).map((row) => row.item_id)),
    /** Dismisses an item and unchecks it; true when it was not dismissed before. */
    dismiss: db.transaction((key: ChangeKey, id: string) => {
      unselect.run(key, id);
      return dismiss.run(key, id).changes > 0;
    }),
    batch(id: string): { key: ChangeKey; batch: Batch; payload: string } | null {
      const row = getBatch.get(id);
      const batch = row ? parsed(batchSchema, row.json) : null;
      return row && batch
        ? { key: row.change_key as ChangeKey, batch, payload: row.payload }
        : null;
    },
    /** Stores a new batch with what it carries; false when the id is taken. */
    acceptBatch(key: ChangeKey, batch: Batch, payload: string): boolean {
      const inserted =
        insertBatch.run(batch.id, key, batch.createdAt, JSON.stringify(batch), payload).changes > 0;
      if (inserted) trackBatchThread(batch);
      return inserted;
    },
    putBatch(batch: Batch): void {
      updateBatch.run(JSON.stringify(batch), batch.id);
      trackBatchThread(batch);
    },
    /**
     * A sent batch, in one step: its items leave the selection, and its drafts
     * are gone, replaced by `items` (an agent batch's comments as items, and
     * the items its replies answered).
     */
    settleSent: db.transaction((key: ChangeKey, batch: Batch, items: readonly ReviewItem[]) => {
      updateBatch.run(JSON.stringify(batch), batch.id);
      trackBatchThread(batch);
      for (const id of batch.itemIds) unselect.run(key, id);
      for (const id of batch.draftIds) dropDraft.run(key, id);
      putItems(key, items);
    }),
    batches: (key: ChangeKey): Batch[] => rows(batchSchema, batchesOf.all(key)),
    /** Batches left in `"sending"` by an earlier crash or reload. */
    sendingBatches(): { key: ChangeKey; batch: Batch }[] {
      return sendingBatchRows.all().flatMap((row) => {
        const value = parsed(batchSchema, row.json);
        return value ? [{ key: row.change_key as ChangeKey, batch: value }] : [];
      });
    },
    /** O(1) check whether any batch ever targeted `threadId`. */
    hasBatchForThread: (threadId: string): boolean => ensureBatchThreads().has(threadId),
    /** Changes with a batch sent to this thread. */
    changesSentTo: (threadId: string): ChangeKey[] =>
      ensureBatchThreads().has(threadId)
        ? batchesByThread.all(threadId).map((row) => row.change_key as ChangeKey)
        : [],
    tray,
    setTray(key: ChangeKey, value: Tray): boolean {
      const changed = JSON.stringify(tray(key)) !== JSON.stringify(value);
      putTray.run(key, JSON.stringify(value));
      return changed;
    },
  };
}

/**
 * A guide run's stored record. `state` is the row's; a `running` row with no
 * thread is waiting for a free slot. `files` is the revision's file list the
 * run was given: the write tool accepts only these paths and takes their blobs.
 */
export const guideRowSchema = z
  .object({
    state: guideStateSchema,
    threadId: z.string().nullable(),
    revision: z.string().nullable(),
    guide: guideSchema.nullable(),
    problem: problemSchema.nullable(),
    queuedAt: z.number(),
    startedAt: z.number().nullable(),
    files: z.array(z.object({ path: z.string(), blob: z.string().nullable() }).strict()).nullable(),
  })
  .strict();
export type GuideRow = z.infer<typeof guideRowSchema>;

/**
 * Whether opening the page queues a run over a settled one: a failed or
 * empty run tried at another head than the one bb has now. A written guide
 * carries forward; a head not read yet asks nothing.
 */
function retries(row: GuideRow, head: string | null): boolean {
  if (row.state === "none")
    return row.revision === null || (head !== null && row.revision !== head);
  return row.state === "failed" && head !== null && row.revision !== head;
}

/** Guide runs, viewed marks and the viewer per repository. */
function guideTables(db: Database) {
  const getGuide = db.prepare<[string], { json: string }>(
    `SELECT json FROM guide WHERE change_key = ?`,
  );
  const putGuide = db.prepare(
    `INSERT INTO guide (change_key, state, thread_id, queued_at, json) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (change_key) DO UPDATE SET state = excluded.state, thread_id = excluded.thread_id,
       queued_at = excluded.queued_at, json = excluded.json`,
  );
  const byThread = db.prepare<[string], { change_key: string; json: string }>(
    `SELECT change_key, json FROM guide WHERE thread_id = ?`,
  );
  const running = db.prepare<[], { change_key: string; json: string }>(
    `SELECT change_key, json FROM guide WHERE state = 'running' ORDER BY queued_at, change_key`,
  );
  const viewedOf = db.prepare<[string], { path: string; blob: string }>(
    `SELECT path, blob FROM viewed WHERE change_key = ? LIMIT 10000`,
  );
  const markViewed = db.prepare(
    `INSERT INTO viewed (change_key, path, blob) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
  );
  const unmarkViewed = db.prepare(
    `DELETE FROM viewed WHERE change_key = ? AND path = ? AND blob = ?`,
  );
  const getViewer = db.prepare<[string], { login: string }>(
    `SELECT login FROM viewer WHERE repo = ?`,
  );
  const putViewer = db.prepare(
    `INSERT INTO viewer (repo, login) VALUES (?, ?) ON CONFLICT (repo) DO UPDATE SET login = excluded.login`,
  );
  const getRevisionSummary = db.prepare<[string, string], { json: string }>(
    `SELECT json FROM revision_summary WHERE base = ? AND head = ?`,
  );
  const putRevisionSummary = db.prepare(
    `INSERT INTO revision_summary (base, head, json) VALUES (?, ?, ?)
     ON CONFLICT (base, head) DO UPDATE SET json = excluded.json`,
  );
  const revisionSummaryCache = boundedCache<string, RevisionSummary>(200);

  const guide = (key: ChangeKey): GuideRow | null => {
    const row = getGuide.get(key);
    return row ? parsed(guideRowSchema, row.json) : null;
  };
  const put = (key: ChangeKey, row: GuideRow) =>
    putGuide.run(key, row.state, row.threadId, row.queuedAt, JSON.stringify(row));
  return {
    guide,
    putGuide: put,
    /**
     * Queues the Change's guide run unless one is running: when it has none,
     * when `again`, or when the last one failed or found no files at another
     * head than `head`, the head bb has read now. One transaction, so two
     * clients claim once.
     */
    claimGuide: db.transaction(
      (key: ChangeKey, now: number, again: boolean, head: string | null): boolean => {
        const before = guide(key);
        if (before?.state === "running") return false;
        if (before && !again && !retries(before, head)) return false;
        put(key, {
          state: "running",
          threadId: null,
          revision: null,
          guide: before?.guide ?? null,
          problem: null,
          queuedAt: now,
          startedAt: null,
          files: null,
        });
        return true;
      },
    ),
    guideByThread(threadId: string): { key: ChangeKey; row: GuideRow } | null {
      const row = byThread.get(threadId);
      const value = row ? parsed(guideRowSchema, row.json) : null;
      return row && value ? { key: row.change_key as ChangeKey, row: value } : null;
    },
    /** Running rows, oldest queued first: started ones and those waiting. */
    runningGuides(): { key: ChangeKey; row: GuideRow }[] {
      return running.all().flatMap((row) => {
        const value = parsed(guideRowSchema, row.json);
        return value ? [{ key: row.change_key as ChangeKey, row: value }] : [];
      });
    },
    viewed: (key: ChangeKey): Viewed[] => viewedOf.all(key),
    /** Marks or unmarks a file at a blob; true when that changed anything. */
    setViewed(key: ChangeKey, path: string, blob: string, viewed: boolean): boolean {
      return (viewed ? markViewed : unmarkViewed).run(key, path, blob).changes > 0;
    },
    /** Marks or unmarks a batch of files in one transaction; true when any row changed. */
    setViewedBatch: db.transaction(
      (key: ChangeKey, marks: readonly Viewed[], viewed: boolean): boolean => {
        const statement = viewed ? markViewed : unmarkViewed;
        let changed = false;
        for (const mark of marks) {
          if (statement.run(key, mark.path, mark.blob).changes > 0) changed = true;
        }
        return changed;
      },
    ),
    viewer: (repo: string): string | null => getViewer.get(repo.toLowerCase())?.login ?? null,
    setViewer(repo: string, login: string): void {
      putViewer.run(repo.toLowerCase(), login);
    },
    revisionSummary(base: string, head: string): RevisionSummary | null {
      const cacheKey = `${base}\u0000${head}`;
      const hit = revisionSummaryCache.get(cacheKey);
      if (hit !== undefined) return hit;
      const row = getRevisionSummary.get(base, head);
      if (!row) return null;
      const value = parsed(revisionSummarySchema, row.json);
      if (value) revisionSummaryCache.set(cacheKey, value);
      return value;
    },
    setRevisionSummary(base: string, head: string, summary: RevisionSummary): void {
      const cacheKey = `${base}\u0000${head}`;
      revisionSummaryCache.set(cacheKey, summary);
      putRevisionSummary.run(base, head, JSON.stringify(summary));
    },
  };
}

/** The Ask thread of each Change: a hidden fork made on its first message. */
function askTables(db: Database) {
  const getAsk = db.prepare<[string], { thread_id: string }>(
    `SELECT thread_id FROM ask_thread WHERE change_key = ?`,
  );
  const putAsk = db.prepare(
    `INSERT INTO ask_thread (change_key, thread_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT (change_key) DO UPDATE SET thread_id = excluded.thread_id, created_at = excluded.created_at`,
  );
  const dropAsk = db.prepare(`DELETE FROM ask_thread WHERE change_key = ?`);
  const askKeysByThread = db.prepare<[string], { change_key: string }>(
    `SELECT change_key FROM ask_thread WHERE thread_id = ?`,
  );
  const dropAskByThread = db.prepare(`DELETE FROM ask_thread WHERE thread_id = ?`);
  return {
    askThread: (key: ChangeKey): string | null => getAsk.get(key)?.thread_id ?? null,
    setAskThread(key: ChangeKey, threadId: string, now: number): void {
      putAsk.run(key, threadId, now);
    },
    dropAskThread: (key: ChangeKey): boolean => dropAsk.run(key).changes > 0,
    dropAskByThread(threadId: string): ChangeKey[] {
      const keys = askKeysByThread.all(threadId).map((row) => row.change_key as ChangeKey);
      if (keys.length > 0) dropAskByThread.run(threadId);
      return keys;
    },
  };
}

/** The last Change each thread was read on, and the host it was read from, kept after its checkout goes. */
function threadChangeTables(db: Database, forgetWork: (threadId: string) => void) {
  const getLastChange = db.prepare<
    [string],
    { change_key: string; host_id: string; host_name: string; inferred: number }
  >(`SELECT change_key, host_id, host_name, inferred FROM thread_change WHERE thread_id = ?`);
  const putLastChange = db.prepare(
    `INSERT INTO thread_change (thread_id, change_key, host_id, host_name, inferred) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET change_key = excluded.change_key,
       host_id = excluded.host_id, host_name = excluded.host_name, inferred = excluded.inferred
     WHERE thread_change.inferred = 1 OR excluded.inferred = 0`,
  );
  const forgetInference = db.prepare(
    `DELETE FROM thread_change WHERE thread_id = ? AND inferred = 1`,
  );
  const dropThreadChange = db.prepare(`DELETE FROM thread_change WHERE thread_id = ?`);
  const dropThreadBranch = db.prepare(`DELETE FROM thread_branch WHERE thread_id = ?`);

  return {
    /** The last GitHub Change the thread was read on, and its checkout's host. */
    lastChange(threadId: string): { key: ChangeKey; host: ForgeHost; inferred: boolean } | null {
      const row = getLastChange.get(threadId);
      return row
        ? {
            key: row.change_key as ChangeKey,
            inferred: row.inferred === 1,
            host: { hostId: row.host_id, hostName: row.host_name },
          }
        : null;
    },
    /** Returns whether the remembered Change moved; a new host name alone is stored quietly. */
    rememberChange(threadId: string, key: ChangeKey, host: ForgeHost, inferred = false): boolean {
      const before = getLastChange.get(threadId);
      if (
        before?.host_id !== host.hostId ||
        before.host_name !== host.hostName ||
        before.change_key !== key ||
        before.inferred !== Number(inferred)
      )
        return (
          putLastChange.run(threadId, key, host.hostId, host.hostName, Number(inferred)).changes >
            0 && before?.change_key !== key
        );
      return false;
    },
    forgetInference: (threadId: string): boolean => forgetInference.run(threadId).changes > 0,
    forgetChange: (threadId: string): boolean => dropThreadChange.run(threadId).changes > 0,
    /** Removes what is remembered of a thread bb deleted: its Change, its branch and what it did. */
    forgetThread: db.transaction((threadId: string) => {
      dropThreadChange.run(threadId);
      dropThreadBranch.run(threadId);
      forgetWork(threadId);
    }),
  };
}

/** What each thread did, for the ones whose checkout other threads share. */
function threadWorkTables(db: Database) {
  const getWork = db.prepare<[string], { seq: number | null; json: string }>(
    `SELECT seq, json FROM thread_work WHERE thread_id = ?`,
  );
  const putWork = db.prepare(
    `INSERT INTO thread_work (thread_id, seq, json) VALUES (?, ?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET seq = excluded.seq, json = excluded.json`,
  );
  const putSeq = db.prepare(`UPDATE thread_work SET seq = ? WHERE thread_id = ?`);
  const dropWork = db.prepare(`DELETE FROM thread_work WHERE thread_id = ?`);
  const cache = boundedCache<string, ThreadWork | null>(FACET_CACHE_MAX);
  const threadWork = (threadId: string): ThreadWork | null => {
    const cached = cache.get(threadId);
    if (cached !== undefined) return cached;
    const row = getWork.get(threadId);
    const stored = row ? parsed(threadWorkSchema, row.json) : null;
    const work = row && stored ? { ...stored, seq: row.seq } : null;
    cache.set(threadId, work);
    return work;
  };
  return {
    /** What the thread did; null for one whose log was never needed. */
    threadWork,
    /** Writes only what `change` replaces. */
    updateThreadWork(threadId: string, change: Partial<ThreadWork>): void {
      const before = threadWork(threadId);
      const work: ThreadWork = {
        ...(before ?? { did: DID_NOTHING, behind: false, own: [], early: false, seq: null }),
        ...change,
      };
      const { seq, ...rest } = work;
      if (
        before &&
        (Object.keys(rest) as (keyof typeof rest)[]).every((key) => rest[key] === before[key])
      ) {
        if (seq === before.seq) return;
        putSeq.run(seq, threadId);
      } else putWork.run(threadId, seq, JSON.stringify(rest));
      cache.set(threadId, work);
    },
    forgetWork(threadId: string): void {
      dropWork.run(threadId);
      cache.delete(threadId);
    },
  };
}

/** Pull request watches, landed work and old branch ids: rows the cutover imports into. */
function cutoverTables(db: Database) {
  const watchesOf = db.prepare<[string], { pr_key: string; json: string }>(
    `SELECT pr_key, json FROM pr_watch WHERE thread_id = ?`,
  );
  const allWatches = db.prepare<[], { thread_id: string; pr_key: string; json: string }>(
    `SELECT thread_id, pr_key, json FROM pr_watch`,
  );
  const watchersOf = db.prepare<[string], { thread_id: string }>(
    `SELECT thread_id FROM pr_watch WHERE pr_key = ?`,
  );
  const getWatch = db.prepare<[string, string], { json: string }>(
    `SELECT json FROM pr_watch WHERE thread_id = ? AND pr_key = ?`,
  );
  const putWatch = db.prepare(
    `INSERT INTO pr_watch (thread_id, pr_key, json) VALUES (?, ?, ?)
     ON CONFLICT (thread_id, pr_key) DO UPDATE SET json = excluded.json`,
  );
  const dropWatch = db.prepare(`DELETE FROM pr_watch WHERE thread_id = ? AND pr_key = ?`);
  const dropWatches = db.prepare(`DELETE FROM pr_watch WHERE thread_id = ?`);
  const getLanded = db.prepare<[string], { json: string }>(
    `SELECT json FROM landed_track WHERE thread_id = ?`,
  );
  const allLanded = db.prepare<[], { thread_id: string }>(`SELECT thread_id FROM landed_track`);
  const putLanded = db.prepare(
    `INSERT INTO landed_track (thread_id, json) VALUES (?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET json = excluded.json`,
  );
  const dropLanded = db.prepare(`DELETE FROM landed_track WHERE thread_id = ?`);
  const getLegacy = db.prepare<[string], { change_key: string }>(
    `SELECT change_key FROM legacy_branch WHERE branch_id = ?`,
  );
  const putLegacy = db.prepare(
    `INSERT INTO legacy_branch (branch_id, change_key) VALUES (?, ?) ON CONFLICT (branch_id) DO NOTHING`,
  );
  const watchKey = (key: string) => key.toLowerCase();
  /** Bumped on every watch mutation so the 10s poll loop avoids full-table scans when idle. */
  let watchVersion = 0;
  let watchSnapshot: { thread_id: string; pr_key: string; json: string }[] | null = null;
  const watchesChanged = () => {
    watchVersion += 1;
    watchSnapshot = null;
  };
  return {
    watchVersion: () => watchVersion,
    /** Every watch, as stored: cached across idle ticks until a write occurs. */
    watchRows: () => {
      watchSnapshot ??= allWatches.all();
      return watchSnapshot;
    },
    watchRowsOf: (threadId: string) => watchesOf.all(threadId),
    watchRow: (threadId: string, prKey: string): string | null =>
      getWatch.get(threadId, watchKey(prKey))?.json ?? null,
    /** Threads that watch the pull request. */
    watchersOf: (prKey: string) => watchersOf.all(watchKey(prKey)).map((row) => row.thread_id),
    putWatch(threadId: string, prKey: string, json: string): void {
      putWatch.run(threadId, watchKey(prKey), json);
      watchesChanged();
    },
    dropWatch(threadId: string, prKey: string): boolean {
      const dropped = dropWatch.run(threadId, watchKey(prKey)).changes > 0;
      if (dropped) watchesChanged();
      return dropped;
    },
    dropWatches(threadId: string): boolean {
      const dropped = dropWatches.run(threadId).changes > 0;
      if (dropped) watchesChanged();
      return dropped;
    },
    /** Replaces multiple watch rows atomically after a wake message is delivered. */
    flushWatches: db.transaction(
      (updates: readonly { threadId: string; prKey: string; json: string | null }[]) => {
        for (const update of updates) {
          if (update.json === null) dropWatch.run(update.threadId, watchKey(update.prKey));
          else putWatch.run(update.threadId, watchKey(update.prKey), update.json);
        }
        watchesChanged();
      },
    ),
    landedRow: (threadId: string): string | null => getLanded.get(threadId)?.json ?? null,
    landedThreads: () => allLanded.all().map((row) => row.thread_id),
    putLanded(threadId: string, json: string): void {
      putLanded.run(threadId, json);
    },
    dropLanded(threadId: string): void {
      dropLanded.run(threadId);
    },
    legacyBranch: (branchId: string): ChangeKey | null =>
      (getLegacy.get(branchId)?.change_key as ChangeKey | undefined) ?? null,
    /** True when the mapping is new. */
    putLegacyBranch: (branchId: string, key: ChangeKey): boolean =>
      putLegacy.run(branchId, key).changes > 0,
  };
}

/** The review page's own state: GitHub's threads, bb's findings and runs, drafts and the selection. */
function reviewTables(db: Database) {
  const getThreads = db.prepare<[string], { json: string }>(
    `SELECT json FROM threads_facet WHERE change_key = ?`,
  );
  const putThreads = db.prepare(
    `INSERT INTO threads_facet (change_key, json) VALUES (?, ?) ON CONFLICT (change_key) DO UPDATE SET json = excluded.json`,
  );
  const findingsOf = db.prepare<[string], { json: string }>(
    `SELECT json FROM finding WHERE change_key = ? ORDER BY rowid`,
  );
  const putFinding = db.prepare(
    `INSERT INTO finding (change_key, id, thread_id, json) VALUES (?, ?, ?, ?)
     ON CONFLICT (change_key, id) DO UPDATE SET json = excluded.json`,
  );
  const draftsOf = db.prepare<[string], { json: string }>(
    `SELECT json FROM draft WHERE change_key = ? ORDER BY created_at, id`,
  );
  const getDraft = db.prepare<[string, string], { json: string }>(
    `SELECT json FROM draft WHERE change_key = ? AND id = ?`,
  );
  const putDraft = db.prepare(
    `INSERT INTO draft (change_key, id, created_at, json) VALUES (?, ?, ?, ?)
     ON CONFLICT (change_key, id) DO UPDATE SET json = excluded.json`,
  );
  const dropDraft = db.prepare(`DELETE FROM draft WHERE change_key = ? AND id = ?`);
  const selectedOf = db.prepare<[string], { item_id: string }>(
    `SELECT item_id FROM selection WHERE change_key = ? ORDER BY item_id`,
  );
  const select = db.prepare(
    `INSERT INTO selection (change_key, item_id) VALUES (?, ?) ON CONFLICT DO NOTHING`,
  );
  const unselect = db.prepare(`DELETE FROM selection WHERE change_key = ? AND item_id = ?`);
  const rows = <T>(schema: z.ZodType<T>, list: { json: string }[]): T[] =>
    list.flatMap((row) => {
      const value = parsed(schema, row.json);
      return value === null ? [] : [value];
    });

  const threads = (key: ChangeKey): Facet<ForgeThread[]> => {
    const row = getThreads.get(key);
    return (row && parsed(threadsFacetSchema, row.json)) ?? EMPTY_FACET;
  };
  const draft = (key: ChangeKey, id: string): Draft | null => {
    const row = getDraft.get(key, id);
    return row ? parsed(draftSchema, row.json) : null;
  };

  const putItems = (key: ChangeKey, items: readonly ReviewItem[]) => {
    for (const item of items) {
      putFinding.run(key, item.id, "", JSON.stringify(item));
    }
  };
  const sending = sendingTables(db, rows, putItems);
  return {
    ...sending,
    /** GitHub's review threads on the Change's pull request. */
    threads,
    setThreads(key: ChangeKey, facet: Facet<ForgeThread[]>): boolean {
      const changed = !sameFacet(threads(key), facet);
      putThreads.run(key, JSON.stringify(facet));
      return changed;
    },
    findings: (key: ChangeKey): ReviewItem[] => rows(reviewItemSchema, findingsOf.all(key)),
    putFindings: db.transaction(putItems),
    drafts: (key: ChangeKey): Draft[] => rows(draftSchema, draftsOf.all(key)),
    draft,
    putDraft(key: ChangeKey, value: Draft): boolean {
      const before = draft(key, value.id);
      putDraft.run(key, value.id, value.createdAt, JSON.stringify(value));
      return JSON.stringify(before) !== JSON.stringify(value);
    },
    dropDraft: (key: ChangeKey, id: string): boolean => dropDraft.run(key, id).changes > 0,
    selected: (key: ChangeKey): string[] => selectedOf.all(key).map((row) => row.item_id),
    setSelected: db.transaction((key: ChangeKey, ids: readonly string[], on: boolean) => {
      let changes = 0;
      for (const id of ids) changes += (on ? select : unselect).run(key, id).changes;
      return changes > 0;
    }),
  };
}

function inboxTables(db: Database) {
  const getInbox = db.prepare<[string], { json: string }>(
    `SELECT json FROM inbox_facet WHERE login = ?`,
  );
  const putInbox = db.prepare(
    `INSERT INTO inbox_facet (login, json) VALUES (?, ?) ON CONFLICT (login) DO UPDATE SET json = excluded.json`,
  );
  const EMPTY_ROWS: SourceRows = { read: null, problem: null };
  const inbox = (login: string): SourceRows => {
    const row = getInbox.get(login);
    return (row && parsed(sourceRowsSchema, row.json)) ?? EMPTY_ROWS;
  };
  const sameRows = (before: SourceRows, after: SourceRows) =>
    JSON.stringify([before.read?.rows ?? null, before.problem]) ===
    JSON.stringify([after.read?.rows ?? null, after.problem]);

  return {
    inbox,
    setInbox(login: string, rows: SourceRows): boolean {
      const changed = !sameRows(inbox(login), rows);
      putInbox.run(login, JSON.stringify(rows));
      return changed;
    },
  };
}

function placementTables(db: Database, onHostForgotten: (hostId: string) => void) {
  const getPlacement = db.prepare<[string], { json: string }>(
    `SELECT json FROM thread_placement WHERE thread_id = ?`,
  );
  const putPlacement = db.prepare(
    `INSERT INTO thread_placement (thread_id, json, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
  );
  const putCheckout = db.prepare(
    `INSERT INTO thread_checkout (thread_id, host_id, path) VALUES (?, ?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET host_id = excluded.host_id, path = excluded.path`,
  );
  const dropCheckout = db.prepare(`DELETE FROM thread_checkout WHERE thread_id = ?`);
  const threadsAt = db.prepare<[string, string], { thread_id: string }>(
    `SELECT thread_id FROM thread_checkout WHERE host_id = ? AND path = ?`,
  );
  const storedHosts = db.prepare<[], { host_id: string }>(
    `SELECT host_id FROM thread_checkout UNION SELECT host_id FROM local_facet
     UNION SELECT host_id FROM checkout_read_as`,
  );
  const threadsOnHost = db.prepare<[string], { thread_id: string }>(
    `SELECT thread_id FROM thread_checkout WHERE host_id = ?`,
  );
  const dropLocalOn = db.prepare(`DELETE FROM local_facet WHERE host_id = ?`);
  const dropReadAsOn = db.prepare(`DELETE FROM checkout_read_as WHERE host_id = ?`);
  const getLocal = db.prepare<[string, string], { json: string }>(
    `SELECT json FROM local_facet WHERE host_id = ? AND path = ?`,
  );
  const goneRows = db.prepare<[], { host_id: string; path: string; gone: string }>(
    `SELECT host_id, path, gone FROM local_facet WHERE gone IS NOT NULL`,
  );
  const putLocal = db.prepare(
    `INSERT INTO local_facet (host_id, path, json, gone) VALUES (?, ?, ?, ?)
     ON CONFLICT (host_id, path) DO UPDATE SET json = excluded.json, gone = excluded.gone`,
  );
  const getBranch = db.prepare<[string], { branch: string | null }>(
    `SELECT branch FROM thread_branch WHERE thread_id = ?`,
  );
  const putBranch = db.prepare(
    `INSERT INTO thread_branch (thread_id, branch) VALUES (?, ?)
     ON CONFLICT (thread_id) DO UPDATE SET branch = excluded.branch`,
  );
  const getThreadCheckout = db.prepare<[string], { host_id: string; path: string }>(
    `SELECT host_id, path FROM thread_checkout WHERE thread_id = ?`,
  );
  const placementRows = db.prepare<[], { host_id: string; path: string; json: string }>(
    `SELECT tc.host_id, tc.path, tp.json FROM thread_checkout tc
     JOIN thread_placement tp ON tp.thread_id = tc.thread_id
     GROUP BY tc.host_id, tc.path ORDER BY tc.host_id, tc.path`,
  );

  // Hot reads are parsed once and kept: every write below goes through this
  // store and drops what it changed, so a cached value is always the row's.
  // Cached values are shared between readers and must not be mutated.
  const localCache = boundedCache<string, Facet<WorkspaceValue>>(LOCAL_CACHE_MAX);
  const localPersistedAt = boundedCache<string, number>(LOCAL_CACHE_MAX);
  const placementCache = boundedCache<string, ThreadPlacement | null>(FACET_CACHE_MAX);
  const defaultBranchCache = boundedCache<string, boolean>(FACET_CACHE_MAX);
  let checkoutsCache: Placement[] | null = null;
  /** Which checkouts hold each ChangeKey, in `checkouts()` order; rebuilt when a checkout or its read moves. */
  let changeIndex: Map<ChangeKey, Placement[]> | null = null;
  const localKey = (hostId: string, path: string) => JSON.stringify([hostId, path]);
  const checkoutsMoved = () => {
    checkoutsCache = null;
    changeIndex = null;
    defaultBranchCache.clear();
  };

  const local = (hostId: string, path: string): Facet<WorkspaceValue> => {
    const cacheKey = localKey(hostId, path);
    const cached = localCache.get(cacheKey);
    if (cached) return cached;
    const row = getLocal.get(hostId, path);
    const facet = (row && parsed(localFacetSchema, row.json)) ?? EMPTY_FACET;
    localCache.set(cacheKey, facet);
    return facet;
  };
  /** The checkouts with no branch to show, read once: asked of every checkout at a time, so apart from their reads. */
  let goneCache: Map<string, CheckoutGone> | null = null;
  const goneCheckouts = (): Map<string, CheckoutGone> => {
    goneCache ??= new Map(
      goneRows.all().flatMap((row) => {
        const gone = checkoutGoneSchema.safeParse(row.gone);
        return gone.success ? [[localKey(row.host_id, row.path), gone.data] as const] : [];
      }),
    );
    return goneCache;
  };
  const checkouts = (): readonly Placement[] => {
    checkoutsCache ??= placementRows.all().flatMap((row) => {
      const value = parsed(threadPlacementSchema, row.json);
      return value?.state === "checkout" ? [value.placement] : [];
    });
    return checkoutsCache;
  };
  const indexCheckout = (index: Map<ChangeKey, Placement[]>, placement: Placement) => {
    const workspace = local(placement.hostId, placement.path).read?.value;
    if (!workspace) return;
    const keys = new Set<ChangeKey>();
    for (const stack of workspace.stacks)
      for (const branch of stack.branches)
        keys.add(changeKeyForBranch(placement.hostId, workspace, branch));
    for (const each of keys) {
      const list = index.get(each);
      if (list) list.push(placement);
      else index.set(each, [placement]);
    }
  };
  const branch = (threadId: string): string | null => getBranch.get(threadId)?.branch ?? null;

  return {
    /** One placement per checkout the placement table knows, by host: what the review page lists. */
    checkouts(): Placement[] {
      return [...checkouts()];
    },
    /** The checkouts whose last read holds the Change, in `checkouts()` order. */
    checkoutsWith(key: ChangeKey): readonly Placement[] {
      if (!changeIndex) {
        const index = new Map<ChangeKey, Placement[]>();
        for (const placement of checkouts()) indexCheckout(index, placement);
        changeIndex = index;
      }
      return changeIndex.get(key) ?? [];
    },
    /** Whether `branch` is `repo`'s own default branch, cached until local facets or checkouts move. */
    isOwnDefault(repo: Repo, branch: string): boolean {
      const cacheKey = JSON.stringify([repo.owner, repo.name, branch]);
      const cached = defaultBranchCache.get(cacheKey);
      if (cached !== undefined) return cached;
      let result: boolean | null = null;
      for (const { hostId, path } of checkouts()) {
        const workspace = local(hostId, path).read?.value;
        if (workspace?.github && workspace.target && sameRepo(workspace.github.repo, repo)) {
          result = isDefaultBranch(workspace, branch);
          break;
        }
      }
      const value = result ?? (branch === "main" || branch === "master");
      defaultBranchCache.set(cacheKey, value);
      return value;
    },
    placement(threadId: string): ThreadPlacement | null {
      const cached = placementCache.get(threadId);
      if (cached !== undefined) return cached;
      const row = getPlacement.get(threadId);
      const value = row ? parsed(threadPlacementSchema, row.json) : null;
      placementCache.set(threadId, value);
      return value;
    },
    setPlacement(threadId: string, value: ThreadPlacement, now: number): boolean {
      const json = JSON.stringify(value);
      const changed = getPlacement.get(threadId)?.json !== json;
      const checkoutBefore = getThreadCheckout.get(threadId);
      putPlacement.run(threadId, json, now);
      if (value.state === "checkout")
        putCheckout.run(threadId, value.placement.hostId, value.placement.path);
      else dropCheckout.run(threadId);
      placementCache.set(threadId, value);
      const checkoutAfter =
        value.state === "checkout"
          ? { host_id: value.placement.hostId, path: value.placement.path }
          : undefined;
      if (
        changed ||
        checkoutBefore?.host_id !== checkoutAfter?.host_id ||
        checkoutBefore?.path !== checkoutAfter?.path
      )
        checkoutsMoved();
      return changed;
    },
    /** Every host a checkout, a read or a setting is stored for. */
    hostIds: (): string[] => storedHosts.all().map((row) => row.host_id),
    /**
     * Forgets a machine bb removed: its threads have no checkout, and its
     * reads and settings go. Returns those threads and how many rows went.
     */
    forgetHost: db.transaction((hostId: string, now: number) => {
      const threads = threadsOnHost.all(hostId).map((row) => row.thread_id);
      const nonePlacement: ThreadPlacement = { state: "none", reason: HOST_REMOVED };
      const none = JSON.stringify(nonePlacement);
      for (const threadId of threads) {
        putPlacement.run(threadId, none, now);
        dropCheckout.run(threadId);
        placementCache.set(threadId, nonePlacement);
      }
      const reads = dropLocalOn.run(hostId).changes;
      goneCache = null;
      const settings = dropReadAsOn.run(hostId).changes;
      for (const cacheKey of localCache.keys()) {
        if ((JSON.parse(cacheKey) as [string, string])[0] === hostId) {
          localCache.delete(cacheKey);
          localPersistedAt.delete(cacheKey);
        }
      }
      onHostForgotten(hostId);
      checkoutsMoved();
      return { threads, rows: threads.length * 2 + reads + settings };
    }),
    /** Every thread last seen on this checkout. */
    threadsAt(hostId: string, path: string): string[] {
      return threadsAt.all(hostId, path).map((row) => row.thread_id);
    },
    local,
    /** Why the checkout has no branch to show, as its last answer said; null when it has one or never answered. */
    gone: (hostId: string, path: string): CheckoutGone | null =>
      goneCheckouts().get(localKey(hostId, path)) ?? null,
    /** Stores the checkout's last read; with `gone`, that it has none, which a failed read since leaves standing. */
    setLocal(
      hostId: string,
      path: string,
      facet: Facet<WorkspaceValue>,
      gone: CheckoutGone | null = null,
    ): boolean {
      const cacheKey = localKey(hostId, path);
      const known = goneCheckouts();
      const goneMoved = (known.get(cacheKey) ?? null) !== gone;
      const changed = !sameFacet(local(hostId, path), facet) || goneMoved;
      const persisted = localPersistedAt.get(cacheKey);
      const nextAt = facet.read?.at ?? 0;
      const skipWrite =
        !changed && persisted !== undefined && Math.abs(nextAt - persisted) < PERSIST_TIMESTAMP_MS;
      if (!skipWrite) {
        putLocal.run(hostId, path, JSON.stringify(facet), gone);
        localPersistedAt.set(cacheKey, nextAt);
      }
      // Write-through: callers immediately read the stored value without SQLite + Zod re-parse.
      localCache.set(cacheKey, facet);
      if (gone) known.set(cacheKey, gone);
      else known.delete(cacheKey);
      // The same branches keep the same keys, so an unchanged read leaves the index.
      if (changed) {
        changeIndex = null;
        defaultBranchCache.clear();
      }
      return changed;
    },
    /** The thread's branch in its checkout, as last worked out. */
    branch,
    setBranch(threadId: string, name: string | null): boolean {
      if (branch(threadId) === name) return false;
      putBranch.run(threadId, name);
      return true;
    },
  };
}

function forgeFacetTables(db: Database, review: ReturnType<typeof reviewTables>) {
  const getForge = db.prepare<[string], { json: string }>(
    `SELECT json FROM forge_facet WHERE change_key = ?`,
  );
  const forgeForBranch = db.prepare<[string, string, string], { change_key: string; json: string }>(
    `SELECT change_key, json FROM forge_facet
     WHERE ${FORGE_GITHUB_KEY} AND ${FORGE_BRANCH} = ? AND change_key >= ? AND change_key < ?`,
  );
  const putForge = db.prepare(
    `INSERT INTO forge_facet (change_key, json) VALUES (?, ?) ON CONFLICT (change_key) DO UPDATE SET json = excluded.json`,
  );
  const getChecks = db.prepare<[string], { json: string }>(
    `SELECT json FROM checks_facet WHERE change_key = ?`,
  );
  const putChecks = db.prepare(
    `INSERT INTO checks_facet (change_key, json) VALUES (?, ?) ON CONFLICT (change_key) DO UPDATE SET json = excluded.json`,
  );

  type ForgeProblemEntry = { problem: Problem; at: number; generation?: number };

  const forgeCache = boundedCache<ChangeKey, Facet<ForgeValue>>(FACET_CACHE_MAX);
  const forgePersistedAt = boundedCache<ChangeKey, number>(FACET_CACHE_MAX);
  const checksCache = boundedCache<ChangeKey, Facet<ChecksValue>>(FACET_CACHE_MAX);
  const checksPersistedAt = boundedCache<ChangeKey, number>(FACET_CACHE_MAX);
  const knownBranchCache = boundedCache<string, ChangeKey | null>(FACET_CACHE_MAX);
  const forgeReadGen = boundedCache<ChangeKey, number>(FACET_CACHE_MAX);
  // A failed read describes one reader's connection. Only successful data is shared and persisted.
  const forgeProblems = new Map<
    string | undefined,
    ReturnType<typeof boundedCache<ChangeKey, ForgeProblemEntry>>
  >();

  const activeProblem = (
    key: ChangeKey,
    hostId: string | undefined,
    readAt: number | null,
  ): Problem | null => {
    const entry = forgeProblems.get(hostId)?.get(key);
    if (!entry) return null;
    if (readAt !== null) {
      const readGen = forgeReadGen.get(key);
      if (entry.generation !== undefined && readGen !== undefined) {
        if (entry.generation < readGen) return null;
      } else if (entry.generation === undefined && entry.at <= readAt) {
        return null;
      }
    }
    return entry.problem;
  };

  const storedForge = (key: ChangeKey): Facet<ForgeValue> => {
    const cached = forgeCache.get(key);
    if (cached) return cached;
    const row = getForge.get(key);
    const facet = (row && parsed(forgeFacetSchema, row.json)) ?? EMPTY_FACET;
    forgeCache.set(key, facet);
    return facet;
  };
  const storedChecks = (key: ChangeKey): Facet<ChecksValue> => {
    const cached = checksCache.get(key);
    if (cached) return cached;
    const row = getChecks.get(key);
    const facet = (row && parsed(checksFacetSchema, row.json)) ?? EMPTY_FACET;
    checksCache.set(key, facet);
    return facet;
  };
  const forge = (key: ChangeKey, hostId?: string): Facet<ForgeValue> => {
    const read = storedForge(key).read;
    return { read, problem: activeProblem(key, hostId, read?.at ?? null) };
  };
  const checks = (key: ChangeKey): Facet<ChecksValue> => {
    const read = storedChecks(key).read;
    return { read, problem: activeProblem(key, undefined, read?.at ?? null) };
  };

  return {
    forge,
    /** A unique cached Change, keeping an existing inference in the absence of conflicting evidence. */
    knownBranchChange(repo: Repo, branch: string, inferred?: ChangeKey): ChangeKey | null {
      const cacheKey = JSON.stringify([repo.owner, repo.name, branch, inferred ?? null]);
      if (knownBranchCache.has(cacheKey)) return knownBranchCache.get(cacheKey) ?? null;
      const prefix = `gh:${repo.owner}/${repo.name}`;
      // Bound the index scan to this repository: ";" follows ":" in the key's binary sort order.
      let match: { key: ChangeKey; eligible: boolean } | null = null;
      for (const row of forgeForBranch.all(branch, `${prefix}:`, `${prefix};`)) {
        const key = changeKeySchema.safeParse(row.change_key);
        if (!key.success) continue;
        const parsedKey = parseChangeKey(key.data);
        if (parsedKey?.kind !== "gh" || parsedKey.branch !== branch) continue;
        const read = parsed(forgeFacetSchema, row.json)?.read;
        if (!read) continue;
        // A different head owner is evidence of ambiguity even without a PR.
        if (match) {
          knownBranchCache.set(cacheKey, null);
          return null;
        }
        match = {
          key: key.data,
          eligible:
            key.data === inferred || read.value !== null || parsedKey.headOwner === repo.owner,
        };
      }
      const result = match ? (match.eligible ? match.key : null) : (inferred ?? null);
      knownBranchCache.set(cacheKey, result);
      return result;
    },
    setForge(key: ChangeKey, facet: Facet<ForgeValue>): boolean {
      const before = storedForge(key);
      const changed = !sameFacet({ read: before.read, problem: null }, facet);
      const persisted = forgePersistedAt.get(key);
      const nextAt = facet.read?.at ?? 0;
      const skipWrite =
        !changed && persisted !== undefined && Math.abs(nextAt - persisted) < PERSIST_TIMESTAMP_MS;
      if (!skipWrite) {
        putForge.run(key, JSON.stringify(facet));
        forgePersistedAt.set(key, nextAt);
      }
      forgeCache.set(key, facet);
      if (changed || before.read === null) knownBranchCache.clear();
      return changed;
    },
    checks,
    threads: (key: ChangeKey): Facet<ForgeThread[]> => {
      const read = review.threads(key).read;
      return { read, problem: activeProblem(key, undefined, read?.at ?? null) };
    },
    setForgeProblem(
      key: ChangeKey,
      hostId: string | undefined,
      next: Problem | null,
      meta?: { at?: number; generation?: number },
    ): boolean {
      const readAt = storedForge(key).read?.at ?? null;
      const before = activeProblem(key, hostId, readAt);
      const changed = JSON.stringify(before) !== JSON.stringify(next);
      if (next) {
        const problems =
          forgeProblems.get(hostId) ?? boundedCache<ChangeKey, ForgeProblemEntry>(FACET_CACHE_MAX);
        problems.set(key, {
          problem: next,
          at: meta?.at ?? Date.now(),
          ...(meta?.generation !== undefined ? { generation: meta.generation } : {}),
        });
        forgeProblems.set(hostId, problems);
      } else {
        forgeProblems.get(hostId)?.delete(key);
      }
      return changed;
    },
    /** Clears scoped problems from reads older than `generation`; returns affected scopes. */
    clearOlderForgeProblems(key: ChangeKey, generation: number): (string | undefined)[] {
      forgeReadGen.set(key, Math.max(forgeReadGen.get(key) ?? 0, generation));
      const cleared: (string | undefined)[] = [];
      for (const [hostId, problems] of forgeProblems) {
        const entry = problems.get(key);
        if (!entry) continue;
        if (entry.generation === undefined || entry.generation < generation) {
          problems.delete(key);
          cleared.push(hostId);
        }
      }
      return cleared;
    },
    clearHostForgeProblems(hostId: string): void {
      forgeProblems.delete(hostId);
    },
    /** A forge read publishes its PR, checks and review threads together. */
    setForgeFacets: db.transaction(
      (
        key: ChangeKey,
        facets: {
          forge: Facet<ForgeValue>;
          checks: Facet<ChecksValue>;
          threads: Facet<ForgeThread[]>;
        },
      ) => {
        const beforeForge = storedForge(key);
        const beforeChecks = storedChecks(key);
        const forgeChanged = !sameFacet({ read: beforeForge.read, problem: null }, facets.forge);
        const checksChanged = !sameFacet({ read: beforeChecks.read, problem: null }, facets.checks);

        const forgeAt = facets.forge.read?.at ?? 0;
        const persistedForge = forgePersistedAt.get(key);
        if (
          forgeChanged ||
          persistedForge === undefined ||
          Math.abs(forgeAt - persistedForge) >= PERSIST_TIMESTAMP_MS
        ) {
          putForge.run(key, JSON.stringify(facets.forge));
          forgePersistedAt.set(key, forgeAt);
        }

        const checksAt = facets.checks.read?.at ?? 0;
        const persistedChecks = checksPersistedAt.get(key);
        if (
          checksChanged ||
          persistedChecks === undefined ||
          Math.abs(checksAt - persistedChecks) >= PERSIST_TIMESTAMP_MS
        ) {
          putChecks.run(key, JSON.stringify(facets.checks));
          checksPersistedAt.set(key, checksAt);
        }

        forgeCache.set(key, facets.forge);
        checksCache.set(key, facets.checks);
        if (forgeChanged || beforeForge.read === null) knownBranchCache.clear();
        return {
          forge: forgeChanged,
          checks: checksChanged,
          threads: review.setThreads(key, facets.threads),
        };
      },
    ),
  };
}

export function openStore(bb: BbPluginApi) {
  const db: Database = bb.storage.database();
  bb.storage.migrate(db, MIGRATIONS);

  const review = reviewTables(db);
  const { forgetWork, ...threadWork } = threadWorkTables(db);
  const forgeFacets = forgeFacetTables(db, review);
  const hostForgottenListeners = new Set<(hostId: string) => void>();
  const notifyHostForgotten = (hostId: string) => {
    forgeFacets.clearHostForgeProblems(hostId);
    for (const listener of hostForgottenListeners) listener(hostId);
  };
  // Every setter stores its value and returns whether a reader would see a change.
  return {
    ...review,
    ...guideTables(db),
    ...askTables(db),
    ...cutoverTables(db),
    ...threadChangeTables(db, forgetWork),
    ...threadWork,
    ...inboxTables(db),
    ...placementTables(db, notifyHostForgotten),
    ...forgeFacets,
    /** Subscribes to `forgetHost` so caches outside the store can drop forgotten host entries. */
    onHostForgotten(listener: (hostId: string) => void): () => void {
      hostForgottenListeners.add(listener);
      return () => hostForgottenListeners.delete(listener);
    },
  };
}
