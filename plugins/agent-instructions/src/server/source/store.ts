import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { watch, type FSWatcher } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CatalogChange, CatalogListing, ChangeResult } from "../../contract/catalog.ts";
import { editableText, linksInto, pathError } from "../../core/edit-rules.ts";
import { readOnlyRefusal } from "../../core/block.ts";
import {
  compose,
  rulesSchema,
  sameRule,
  withoutTarget,
  type Rule,
  type RuleChange,
  type RulesState,
  type Session,
} from "../../core/rules.ts";
import {
  isIgnoredEntryName,
  sameManifest,
  sha256Bytes,
  type SyncManifest,
  type WalkResult,
} from "../../core/sync-paths.ts";
import { pathExists, writeJsonAtomic } from "../../files/json.ts";
import {
  deleteSyncFileAndPrune,
  ensureSourceFolders,
  readSyncFile,
  walkSyncTree,
  writeSyncFileAtomic,
} from "../../files/sync-tree.ts";
import { applyCatalogChange, type CatalogOpContext } from "./catalog-ops.ts";
import { ITEM_ID_PATTERN, parseDocFile, serializeRuleFile } from "../../core/source-format.ts";
import {
  createSourceLoadCaches,
  hasCatalogChanged,
  hasTrashChanged,
  loadDocs,
  loadRules,
  loadSkills,
  partitionManifestPaths,
  readSkillFileBuffers,
  TrashStore,
  type LoadedDoc,
  type UnreadableRule,
  type LoadedSkill,
  type SourceLogger,
  type TrashMeta,
} from "./loader.ts";

export type SourceChangeEvent = {
  reason: "disk" | "local" | "sync";
  /** Host that triggered a sync pull, so the sync manager does not echo back to it. */
  originHostId?: string;
  revision: number;
  rulesRevision: number;
  catalogChanged: boolean;
  rulesChanged: boolean;
  manifestChanged: boolean;
};

export type ReloadOutcome = {
  changed: boolean;
  catalogChanged: boolean;
  rulesChanged: boolean;
  manifestChanged: boolean;
};

type PersistedRevisions = {
  version: 1;
  rulesRevision: number;
  rulesHash: string;
};

const REMEMBERED_SESSIONS = 200;
const WATCH_DEBOUNCE_MS = 150;
const MIGRATION_MARKER_FILE = "migration.json";
const LEGACY_DB_FILE = "data.db";
const BACKUP_PREFIX = ".source-backup-";
const RESTORE_MARKER_FILE = "restore-pending.json";
const GUARD_HELD =
  "Publishing, mirror sync, and edits stay blocked so an empty or wrong catalog never replaces the published one.";
const UNCHANGED_RELOAD: ReloadOutcome = {
  changed: false,
  catalogChanged: false,
  rulesChanged: false,
  manifestChanged: false,
};

function backupGuardMessage(args: {
  pluginDir: string;
  sourceDir: string;
  legacyDbPath: string;
  restorePendingPath: string;
  backups: readonly string[];
  sourcePresent: boolean;
  hasRestoreMarker: boolean;
}): string {
  const {
    pluginDir,
    sourceDir,
    legacyDbPath,
    restorePendingPath,
    backups,
    sourcePresent,
    hasRestoreMarker,
  } = args;
  const backupList = backups.join(", ");
  if (sourcePresent && hasRestoreMarker) {
    return (
      `Leftover backup folder(s) (${backupList}) and a restore marker (${restorePendingPath}) sit beside source/ in ${pluginDir}. ${GUARD_HELD} ` +
      `Agents keep source/'s rules meanwhile. ` +
      `Open ${restorePendingPath} and check its "state": ` +
      `if "state" is "restore", move ${sourceDir} away, move the named backup to ${sourceDir}, delete any remaining backups and ${restorePendingPath}, and reload the plugin; ` +
      `if "state" is "drop", keep ${sourceDir}, delete the backup folder(s) and ${restorePendingPath}, and reload the plugin; ` +
      `if ${restorePendingPath} is empty, unreadable, or names nothing, choose the right backup or ${sourceDir} by hand (keep ${sourceDir}, or move ${sourceDir} away and move the chosen backup to ${sourceDir}), delete any remaining backups and ${restorePendingPath}, and reload the plugin.`
    );
  }
  if (sourcePresent) {
    return (
      `Leftover backup folder(s) sit beside source/ in ${pluginDir} (${backupList}). ${GUARD_HELD} ` +
      `Agents keep source/'s rules meanwhile. ` +
      `To keep source/, delete the backup folder(s) and reload the plugin. ` +
      `To use a backup instead, move ${sourceDir} away, move the right backup to ${sourceDir}, delete any remaining backups, and reload the plugin.`
    );
  }
  if (hasRestoreMarker) {
    return (
      `source/ is missing in ${pluginDir}, and leftover backup folder(s) (${backupList}) and a restore marker (${restorePendingPath}) are present. ${GUARD_HELD} ` +
      `Open ${restorePendingPath} and check its "state": ` +
      `if "state" is "restore" or "drop" (with source/ missing, the backup is the only copy, so restore it), move the named backup to ${sourceDir}, delete any remaining backups and ${restorePendingPath}, and reload the plugin; ` +
      `if ${restorePendingPath} is empty, unreadable, or names nothing, choose the right backup by hand, move it to ${sourceDir}, delete any remaining backups and ${restorePendingPath}, and reload the plugin. ` +
      `To start empty on purpose, delete every backup and ${restorePendingPath}, move ${legacyDbPath} (if present) out of ${pluginDir}, and reload the plugin.`
    );
  }
  return (
    `source/ is missing in ${pluginDir}, and leftover backup folder(s) are present (${backupList}). ${GUARD_HELD} ` +
    `To restore a backup, move the right backup to ${sourceDir}, delete any remaining backups, and reload the plugin. ` +
    `To start empty on purpose, delete every backup, move ${legacyDbPath} (if present) out of ${pluginDir}, and reload the plugin.`
  );
}

async function readPersistedRevisions(
  revisionsPath: string,
): Promise<{ rulesRevision: number; rulesHash: string | null } | null> {
  try {
    const parsed = JSON.parse(await readFile(revisionsPath, "utf8")) as PersistedRevisions;
    if (
      parsed &&
      parsed.version === 1 &&
      typeof parsed.rulesRevision === "number" &&
      Number.isInteger(parsed.rulesRevision) &&
      parsed.rulesRevision >= 0
    ) {
      return {
        rulesRevision: parsed.rulesRevision,
        rulesHash: typeof parsed.rulesHash === "string" ? parsed.rulesHash : null,
      };
    }
  } catch {
    // No persisted revisions yet.
  }
  return null;
}

async function writePersistedRevisions(
  revisionsPath: string,
  tmpDir: string,
  rulesRevision: number,
  rulesHash: string,
  log: SourceLogger,
): Promise<void> {
  const payload: PersistedRevisions = { version: 1, rulesRevision, rulesHash };
  await writeJsonAtomic(revisionsPath, tmpDir, payload).catch((error) => {
    log.warn(
      `failed to persist revisions: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
}

/** Writes `nextRules` to `source/rules/*.md` and removes only previously valid deleted rule files. */
async function writeRulesToDisk(args: {
  sourceDir: string;
  tmpDir: string;
  nextRules: Rule[];
  validRuleIds: ReadonlySet<string>;
  manifest: SyncManifest;
}): Promise<void> {
  const { sourceDir, tmpDir, nextRules, validRuleIds, manifest } = args;
  const validated = rulesSchema.parse(nextRules);
  const seenLower = new Set<string>();
  for (const rule of validated) {
    if (!ITEM_ID_PATTERN.test(rule.id)) {
      throw new Error(`Invalid rule id ${JSON.stringify(rule.id)}`);
    }
    const lower = rule.id.toLowerCase();
    if (seenLower.has(lower)) {
      throw new Error(`Duplicate rule id (case-insensitive): ${JSON.stringify(rule.id)}`);
    }
    seenLower.add(lower);
  }
  await ensureSourceFolders(sourceDir);
  const wantedIds = new Set(validated.map((r) => r.id));
  // Only delete files corresponding to previously loaded valid rules that were removed;
  // unparseable `rules/*.md` files stay untouched on disk so user work is never lost.
  for (const oldId of validRuleIds) {
    if (!wantedIds.has(oldId)) {
      await deleteSyncFileAndPrune(sourceDir, `rules/${oldId}.md`);
    }
  }
  for (let i = 0; i < validated.length; i++) {
    const rule = validated[i]!;
    const relPath = `rules/${rule.id}.md`;
    const serialized = serializeRuleFile(rule, i);
    const bytes = Buffer.from(serialized, "utf8");
    const sha = sha256Bytes(bytes);
    if (manifest[relPath]?.sha256 === sha) continue;
    await writeSyncFileAtomic(sourceDir, tmpDir, relPath, bytes, false);
  }
}

async function readFileFreshFromDisk(
  sourceDir: string,
  target: { doc: string } | { skill: string; path: string },
) {
  if ("doc" in target) {
    if (!ITEM_ID_PATTERN.test(target.doc)) return null;
    const raw = await readSyncFile(sourceDir, `instructions/${target.doc}.md`);
    if (!raw) return null;
    const text = editableText(raw.bytes);
    if (text === null) return null;
    const parsed = parseDocFile(target.doc, text);
    return {
      bytes: Buffer.from(parsed.body, "utf8"),
      sha256: raw.sha256,
      executable: false,
    };
  }
  if (pathError(target.path, target.skill) !== null) return null;
  const raw = await readSyncFile(sourceDir, `skills/${target.skill}/${target.path}`);
  if (!raw) return null;
  return { bytes: raw.bytes, sha256: raw.sha256, executable: raw.executable };
}

class FileSourceStore {
  readonly pluginDir: string;
  readonly sourceDir: string;
  readonly tmpDir: string;

  private readonly revisionsPath: string;
  private readonly trash: TrashStore;
  private readonly caches = createSourceLoadCaches();

  private currentRevision = 0;
  private rulesRevision = 0;
  private persistedRulesHash: string | null = null;
  private booted = false;
  /**
   * Non-null when boot's source guard detected a state where publishing, mirror sync, or edits
   * could overwrite the published catalog with an empty or wrong one (for example, `data.db`
   * exists without both `source/` and `migration.json`, or a leftover backup folder / restore
   * marker sits in `pluginDir`). Boot still serves a present `source/` read-only so agents keep
   * their rules until the operator resolves it and reloads.
   */
  private blockedReason: string | null = null;

  private currentManifest: SyncManifest = Object.create(null) as SyncManifest;
  private currentLastWalk: WalkResult = {
    manifest: this.currentManifest,
    symlinks: [],
    tooLarge: [],
    truncated: false,
  };
  private loadedDocs: LoadedDoc[] = [];
  private loadedSkills: LoadedSkill[] = [];
  private loadedRules: Rule[] = [];
  /** Rule IDs that parsed validly on the last load; unparseable rule files are never auto-deleted. */
  private validRuleIds = new Set<string>();
  private loadedConflicts: string[] = [];
  private unreadableRules: UnreadableRule[] = [];
  private deleted: TrashMeta[] = [];

  private readonly sessions = new Map<string, Session>();
  private readonly listeners = new Set<(event: SourceChangeEvent) => void>();

  private watcher: FSWatcher | null = null;
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private diskDirty = true;
  private disposed = false;

  // Serialize all disk reads/writes and reloads through one queue.
  private queue: Promise<unknown> = Promise.resolve();

  private readonly bb: BbPluginApi;

  constructor(bb: BbPluginApi) {
    this.bb = bb;
    this.pluginDir = join(bb.server.experimental_dataDir, "plugins", bb.pluginId);
    this.sourceDir = join(this.pluginDir, "source");
    this.tmpDir = join(this.pluginDir, ".tmp");
    this.revisionsPath = join(this.pluginDir, "revisions.json");
    this.trash = new TrashStore(join(this.pluginDir, "trash"), this.tmpDir);
  }

  private emit(event: SourceChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        this.bb.log.warn(
          `source change listener failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  /** Serializes an external operation (such as mirror sync) with store mutations. */
  withLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Non-null when boot's source guard blocked publishing, mirror sync, and edits. */
  blocked(): string | null {
    return this.blockedReason;
  }

  publishBlocked(): string | null {
    return this.blockedReason;
  }

  /** Refuses as read-only while boot's source guard holds (see `blockedReason`). */
  private assertSourceWritable(): void {
    if (this.blockedReason === null) return;
    throw new experimental_PluginRpcRefusal(readOnlyRefusal(this.blockedReason));
  }

  /**
   * Blocks writes, reloads, publishing, and mirror sync. Boot still serves a present `source/`
   * read-only, so agents keep their rules while the operator resolves the issue and reloads.
   */
  private blockSource(reason: string): void {
    this.blockedReason = reason;
    this.bb.log.error(reason);
  }

  /**
   * Guards against publishing an empty or wrong catalog over the published one, without reading
   * `data.db` or `restore-pending.json` or deleting/moving any leftover files:
   * - Leftover backup folders (`.source-backup-*`) or a restore marker (`restore-pending.json`)
   *   block publishing, mirror sync, and edits until the operator resolves them.
   * - Any `data.db` present without both `source/` and `migration.json` blocks publishing,
   *   mirror sync, and edits without creating `source/`.
   */
  private async checkSourceGuard(): Promise<void> {
    const entries = await readdir(this.pluginDir).catch((): string[] => []);
    const sourcePresent = await pathExists(this.sourceDir);
    const legacyDbPath = join(this.pluginDir, LEGACY_DB_FILE);
    const restorePendingPath = join(this.pluginDir, RESTORE_MARKER_FILE);
    const hasRestoreMarker = entries.includes(RESTORE_MARKER_FILE);
    const backups = entries
      .filter((e) => e.startsWith(BACKUP_PREFIX))
      .sort()
      .map((e) => join(this.pluginDir, e));

    if (backups.length > 0) {
      this.blockSource(
        backupGuardMessage({
          pluginDir: this.pluginDir,
          sourceDir: this.sourceDir,
          legacyDbPath,
          restorePendingPath,
          backups,
          sourcePresent,
          hasRestoreMarker,
        }),
      );
      return;
    }

    if (hasRestoreMarker) {
      this.blockSource(
        sourcePresent
          ? `A leftover restore marker (${restorePendingPath}) sits beside source/ in ${this.pluginDir}. ${GUARD_HELD} ` +
              `Agents keep source/'s rules meanwhile. ` +
              `Confirm ${this.sourceDir} holds the right catalog, delete ${restorePendingPath}, and reload the plugin.`
          : `source/ is missing in ${this.pluginDir}, and a leftover restore marker (${restorePendingPath}) is present. ${GUARD_HELD} ` +
              `To put source/ back, restore ${this.sourceDir} from a backup or another machine's mirror, delete ${restorePendingPath}, and reload the plugin. ` +
              `To start empty on purpose, delete ${restorePendingPath}, move ${legacyDbPath} (if present) out of ${this.pluginDir}, and reload the plugin.`,
      );
      return;
    }

    if (!(await pathExists(legacyDbPath))) return;
    const markerPath = join(this.pluginDir, MIGRATION_MARKER_FILE);
    const hasMigrationMarker = await pathExists(markerPath);
    if (sourcePresent && hasMigrationMarker) return;

    if (sourcePresent) {
      this.blockSource(
        `source/ sits beside ${legacyDbPath} in ${this.pluginDir}, so boot cannot confirm source/ holds the complete catalog. ${GUARD_HELD} ` +
          `Agents keep source/'s rules meanwhile. ` +
          `Confirm ${this.sourceDir} holds the right catalog, move ${legacyDbPath} out of ${this.pluginDir}, and reload the plugin. ` +
          `If ${this.sourceDir} is empty or not the right catalog, restore ${this.sourceDir} from a backup or another machine's mirror first, then move ${legacyDbPath} out of ${this.pluginDir} and reload the plugin.`,
      );
      return;
    }

    const legacyList = hasMigrationMarker ? `${markerPath} and ${legacyDbPath}` : legacyDbPath;
    const verb = hasMigrationMarker ? "are" : "is";
    const moveDbIfUnmarked = hasMigrationMarker
      ? ""
      : `, move ${legacyDbPath} out of ${this.pluginDir},`;
    this.blockSource(
      `source/ is missing in ${this.pluginDir}, while ${legacyList} ${verb} still present. ` +
        `Publishing, mirror sync, and edits stay blocked so an empty catalog never replaces the published one. ` +
        `To put source/ back, restore ${this.sourceDir} from a backup or another machine's mirror${moveDbIfUnmarked} and reload the plugin. ` +
        `To start empty on purpose, move ${legacyDbPath} out of ${this.pluginDir} and reload the plugin.`,
    );
  }

  /** Loads a present `source/` once, read-only, while the source guard blocks boot. */
  private async loadBlockedSnapshot(): Promise<void> {
    if (!(await pathExists(this.sourceDir))) return;
    try {
      await this.loadPersistedRevisions();
      await this.reloadUnlocked("local", undefined, { whileBlocked: true });
    } catch (error) {
      this.bb.log.warn(
        `could not read source/ while blocked: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private async loadPersistedRevisions(): Promise<void> {
    const persisted = await readPersistedRevisions(this.revisionsPath);
    if (persisted) {
      this.rulesRevision = persisted.rulesRevision;
      this.persistedRulesHash = persisted.rulesHash;
    }
  }

  /** Loads the source folder (or enters a read-only blocked state when the source guard trips). */
  async load(): Promise<void> {
    await this.withLock(async () => {
      await this.checkSourceGuard();
      if (this.blockedReason !== null) {
        // Serve a present source/ read-only so agents keep their rules; never create one.
        await this.loadBlockedSnapshot();
        this.booted = true;
        return;
      }
      await ensureSourceFolders(this.sourceDir);
      await this.loadPersistedRevisions();
      await this.reloadUnlocked("local");
      this.booted = true;
    });
  }

  private scheduleWatchReload(): void {
    if (this.disposed) return;
    if (this.watchTimer) clearTimeout(this.watchTimer);
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null;
      if (this.disposed) return;
      void this.withLock(() => this.reloadUnlocked("disk")).catch((error) => {
        this.bb.log.warn(
          `source watch reload failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }, WATCH_DEBOUNCE_MS);
  }

  /** Starts watching `sourceDir` for external edits made by agents or users. */
  startWatch(): void {
    if (this.disposed) return;
    if (this.watcher) return;
    try {
      this.watcher = watch(this.sourceDir, { recursive: true }, (_eventType, filename) => {
        if (typeof filename === "string") {
          const parts = filename.split(/[\\/]/);
          if (parts.some((p) => p && isIgnoredEntryName(p))) return;
        }
        this.diskDirty = true;
        this.scheduleWatchReload();
      });
      if (this.booted && !this.currentLastWalk.truncated) this.diskDirty = false;
      this.watcher.on("error", (error) => {
        this.diskDirty = true;
        this.bb.log.warn(`source watcher error: ${error.message}`);
      });
    } catch (error) {
      this.diskDirty = true;
      this.bb.log.warn(
        `could not start source folder watch: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** Resolves once every queued disk read, write, and reload has settled. */
  async idle(): Promise<void> {
    await this.queue;
  }

  dispose(): void {
    this.disposed = true;
    this.diskDirty = true;
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    this.watcher?.close();
    this.watcher = null;
    this.listeners.clear();
  }

  /** True when the filesystem watcher is active and has observed no local disk edits since the last reload. */
  isDiskClean(): boolean {
    return this.watcher !== null && !this.diskDirty && !this.currentLastWalk.truncated;
  }

  onChange(listener: (event: SourceChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** Forces an incremental stat-cached reload from disk (inside the lock). */
  reloadFromDisk(
    reason: SourceChangeEvent["reason"] = "disk",
    originHostId?: string,
  ): Promise<ReloadOutcome> {
    return this.withLock(() => this.reloadUnlocked(reason, originHostId));
  }

  /**
   * Incrementally scans `sourceDir` and trash metadata into memory.
   * Unchanged files reuse their cached digest & parsed metadata without re-reading disk.
   * Caller must hold `withLock`.
   */
  async reloadUnlocked(
    reason: SourceChangeEvent["reason"],
    originHostId?: string,
    options: { whileBlocked?: boolean } = {},
  ): Promise<ReloadOutcome> {
    // A blocked store serves only the read-only snapshot boot took; a walk could pick up a
    // missing or stray source/.
    if (this.blockedReason !== null && options.whileBlocked !== true) {
      return UNCHANGED_RELOAD;
    }
    const walked = await walkSyncTree(this.sourceDir, { statCache: this.caches.statCache });
    this.currentLastWalk = walked;
    this.logWalkWarnings(walked);
    if (walked.truncated) {
      this.diskDirty = true;
      this.bb.log.warn(
        `source: sync cap reached (${Object.keys(walked.manifest).length} files); keeping previous state to avoid partial truncation`,
      );
      return UNCHANGED_RELOAD;
    }
    if (this.watcher !== null) this.diskDirty = false;

    const nextTrash = await this.trash.readMeta(this.deleted);
    const trashChanged = hasTrashChanged(this.deleted, nextTrash);
    const manifestChanged = !sameManifest(walked.manifest, this.currentManifest);
    // The initial empty manifest is not evidence that an empty rules folder
    // matches the last revision. All rules may have been removed while offline.
    const restoring = !this.booted && this.persistedRulesHash !== null;
    if (!manifestChanged && !trashChanged && !restoring) return UNCHANGED_RELOAD;

    const keepFile = (key: string) => Object.hasOwn(walked.manifest, key);
    this.caches.docCache.prune(keepFile);
    this.caches.ruleCache.prune(keepFile);
    this.caches.skillFileMetaCache.prune(keepFile);

    const {
      docPaths,
      rulePaths,
      skillPaths,
      conflicts: nextConflicts,
    } = partitionManifestPaths(walked.manifest);
    const nextDocs = await loadDocs(
      this.sourceDir,
      docPaths,
      walked.manifest,
      this.caches.docCache,
      this.bb.log,
    );
    const {
      rules: nextRules,
      validRuleIds: nextValidRuleIds,
      unreadable: nextUnreadable,
    } = await loadRules(
      this.sourceDir,
      rulePaths,
      walked.manifest,
      this.caches.ruleCache,
      this.bb.log,
    );
    const nextSkills = await loadSkills(
      this.sourceDir,
      skillPaths,
      walked.manifest,
      this.caches.skillFileMetaCache,
      this.caches.skillHeaderCache,
      this.bb.log,
    );

    const nextRulesJson = JSON.stringify(nextRules);
    const nextRulesHash = sha256Bytes(nextRulesJson);
    const rulesChanged = restoring
      ? nextRulesHash !== this.persistedRulesHash
      : nextRulesJson !== JSON.stringify(this.loadedRules);
    const catalogChanged = hasCatalogChanged(
      {
        docs: this.loadedDocs,
        skills: this.loadedSkills,
        conflicts: this.loadedConflicts,
        unreadable: this.unreadableRules,
      },
      {
        docs: nextDocs,
        skills: nextSkills,
        conflicts: nextConflicts,
        unreadable: nextUnreadable,
      },
      trashChanged,
    );

    this.currentManifest = walked.manifest;
    this.loadedDocs = nextDocs;
    this.loadedSkills = nextSkills;
    this.loadedRules = nextRules;
    this.validRuleIds = nextValidRuleIds;
    this.loadedConflicts = nextConflicts;
    this.unreadableRules = nextUnreadable;
    this.deleted = nextTrash;

    if (catalogChanged) this.currentRevision++;
    if (rulesChanged) {
      this.rulesRevision++;
      this.persistedRulesHash = nextRulesHash;
      // A blocked store writes nothing to disk, its revision bookkeeping included.
      if (this.blockedReason === null)
        await writePersistedRevisions(
          this.revisionsPath,
          this.tmpDir,
          this.rulesRevision,
          nextRulesHash,
          this.bb.log,
        );
    }

    const changed = catalogChanged || rulesChanged || manifestChanged;
    if (reason !== "local" && changed) {
      this.emit({
        reason,
        originHostId,
        revision: this.currentRevision,
        rulesRevision: this.rulesRevision,
        catalogChanged,
        rulesChanged,
        manifestChanged,
      });
    }
    return { changed, catalogChanged, rulesChanged, manifestChanged };
  }

  private logWalkWarnings(walked: WalkResult): void {
    if (walked.symlinks.length > 0) {
      this.bb.log.warn(`source: skipped symlinks: ${walked.symlinks.slice(0, 10).join(", ")}`);
    }
    if (walked.tooLarge.length > 0) {
      this.bb.log.warn(
        `source: skipped oversized files: ${walked.tooLarge.slice(0, 10).join(", ")}`,
      );
    }
  }

  /** Reloads after a local mutation and emits one `local` change event. */
  private async commitLocal(force: { catalog?: boolean; rules?: boolean } = {}): Promise<void> {
    const reloaded = await this.reloadUnlocked("local");
    this.emit({
      reason: "local",
      revision: this.currentRevision,
      rulesRevision: this.rulesRevision,
      catalogChanged: reloaded.catalogChanged || force.catalog === true,
      rulesChanged: reloaded.rulesChanged || force.rules === true,
      manifestChanged: reloaded.manifestChanged || true,
    });
  }

  private enabledSkillNames(): Set<string> {
    return new Set(this.loadedSkills.filter((s) => s.enabled && s.valid).map((s) => s.name));
  }

  private async incomingLinks(target: string): Promise<string[]> {
    const others: { name: string; files: { path: string; bytes: Uint8Array }[] }[] = [];
    for (const s of this.loadedSkills) {
      if (!s.enabled || !s.valid || s.name === target) continue;
      const textFiles = s.files.filter((f) => f.text);
      const loaded = await readSkillFileBuffers(this.sourceDir, s.name, textFiles);
      others.push({ name: s.name, files: loaded });
    }
    return linksInto(target, others).map(
      (file) => `${file} links into ${target}, which agents will no longer find`,
    );
  }

  private catalogOpContext(): CatalogOpContext {
    return {
      sourceDir: this.sourceDir,
      tmpDir: this.tmpDir,
      getRevision: () => this.currentRevision,
      getDocs: () => this.loadedDocs,
      getRules: () => this.loadedRules,
      getSkills: () => this.loadedSkills,
      getDeleted: () => this.deleted,
      enabledSkillNames: () => this.enabledSkillNames(),
      incomingLinks: (target) => this.incomingLinks(target),
      readSkillFileBuffers: (skillName, files, signal) =>
        readSkillFileBuffers(this.sourceDir, skillName, files, signal),
      readTrashPayload: (entry) => this.trash.readPayload(entry),
      writeTrash: (payload) => this.trash.write(payload),
      removeTrash: (kind, key) => this.trash.remove(kind, key),
      commitLocal: (force) => this.commitLocal(force),
    };
  }

  /** Current in-memory synced manifest snapshot. */
  manifest(): SyncManifest {
    return { ...this.currentManifest };
  }

  /** Metadata from the most recent source tree walk (symlinks, tooLarge, truncated). */
  lastWalk(): WalkResult {
    return this.currentLastWalk;
  }

  // --- PublishSource contract ---
  publishable(): { name: string; treeSha: string }[] {
    return this.loadedSkills
      .filter((s) => s.enabled && s.valid)
      .map((s) => ({ name: s.name, treeSha: s.treeSha }));
  }

  /** Reads a skill's files; throws once `signal` aborts, between files. */
  async skillFiles(
    name: string,
    signal?: AbortSignal,
  ): Promise<{ path: string; executable: boolean; bytes: Uint8Array }[]> {
    const found = this.loadedSkills.find((s) => s.name === name);
    if (!found) return [];
    const buffers = await readSkillFileBuffers(this.sourceDir, name, found.files, signal);
    return buffers.map((f) => ({
      path: f.path,
      executable: f.executable,
      bytes: f.bytes,
    }));
  }

  docs() {
    return this.loadedDocs.map((d) => ({
      id: d.id,
      name: d.name,
      body: d.body,
      enabled: d.enabled,
      sha256: d.sha256,
    }));
  }

  // --- Catalog reads & writes ---
  revision(): number {
    return this.currentRevision;
  }

  findDoc(id: string) {
    const found = this.loadedDocs.find((d) => d.id === id);
    return found
      ? {
          id: found.id,
          name: found.name,
          enabled: found.enabled,
          characters: found.body.length,
          sha256: found.sha256,
        }
      : null;
  }

  findSkill(name: string) {
    const found = this.loadedSkills.find((s) => s.name === name);
    return found
      ? {
          name: found.name,
          description: found.description,
          enabled: found.enabled,
          treeSha: found.treeSha,
          files: found.files.map((f) => ({
            path: f.path,
            executable: f.executable,
            size: f.size,
            text: f.text,
          })),
        }
      : null;
  }

  skills() {
    return this.loadedSkills.map((s) => ({
      name: s.name,
      description: s.description,
      enabled: s.enabled,
      valid: s.valid,
      ...(s.error ? { error: s.error } : {}),
      files: s.files.length,
      bytes: s.files.reduce((sum, f) => sum + f.size, 0),
      treeSha: s.treeSha,
    }));
  }

  conflicts(): string[] {
    return [...this.loadedConflicts];
  }

  listing(): Omit<CatalogListing, "published"> {
    return {
      ...this.blockState(),
      revision: this.currentRevision,
      sourcePath: this.sourceDir,
      conflicts: [...this.loadedConflicts],
      unreadable: this.unreadableRules,
      docs: this.loadedDocs.map((d) => ({
        id: d.id,
        name: d.name,
        enabled: d.enabled,
        characters: d.body.length,
        sha256: d.sha256,
      })),
      skills: this.loadedSkills.map((s) => ({
        name: s.name,
        description: s.description,
        enabled: s.enabled,
        treeSha: s.treeSha,
        files: s.files.map((f) => ({
          path: f.path,
          executable: f.executable,
          size: f.size,
          text: f.text,
        })),
      })),
      deleted: this.deleted.map(({ fileName: _fileName, ...entry }) => entry),
    };
  }

  /** Reads one doc or skill file directly from disk (targeted single-file check, no full walk). */
  readFileFresh(target: { doc: string } | { skill: string; path: string }) {
    return readFileFreshFromDisk(this.sourceDir, target);
  }

  change(change: CatalogChange): Promise<ChangeResult> {
    return this.withLock(async () => {
      this.assertSourceWritable();
      // Always refresh from disk first so external edits are caught as conflicts before writing.
      await this.reloadUnlocked("disk");
      await ensureSourceFolders(this.sourceDir);
      return applyCatalogChange(this.catalogOpContext(), change);
    });
  }

  // --- RuleStore contract ---
  rulesState(): RulesState {
    return { revision: this.rulesRevision, rules: this.loadedRules, ...this.blockState() };
  }

  /** `blocked` and `readOnly` while boot's source guard holds. */
  private blockState(): { blocked?: string; readOnly?: boolean } {
    return this.blockedReason === null ? {} : { blocked: this.blockedReason, readOnly: true };
  }

  updateRules(change: (current: Rule[]) => Rule[]): Promise<RulesState> {
    return this.withLock(async () => {
      await this.reloadUnlocked("disk");
      const next = change([...this.loadedRules]);
      await this.writeRulesUnlocked(next);
      await this.commitLocal({ rules: true });
      return this.rulesState();
    });
  }

  saveRules(nextRules: Rule[], expectedRevision: number): Promise<RulesState & { saved: boolean }> {
    return this.withLock(async () => {
      // Refused before the revision check, so a read-only store never offers to overwrite.
      this.assertSourceWritable();
      await this.reloadUnlocked("disk");
      if (expectedRevision !== this.rulesRevision) return { ...this.rulesState(), saved: false };
      await this.writeRulesUnlocked(nextRules);
      await this.commitLocal({ rules: true });
      return { ...this.rulesState(), saved: true };
    });
  }

  /** Saves or deletes one rule. Another rule's edit never conflicts with it. */
  changeRule(change: RuleChange): Promise<RulesState & { outcome: "saved" | "conflict" }> {
    return this.withLock(async () => {
      this.assertSourceWritable();
      await this.reloadUnlocked("disk");
      const id = change.op === "save" ? change.rule.id : change.previous.id;
      const stored = this.loadedRules.find((rule) => rule.id === id);
      const same =
        change.previous === null
          ? stored === undefined
          : stored !== undefined && sameRule(stored, change.previous);
      if (!same) return { ...this.rulesState(), outcome: "conflict" as const };
      if (change.op === "delete") {
        await this.trashRule(change.previous);
        await this.writeRulesUnlocked(this.loadedRules.filter((rule) => rule.id !== id));
      } else {
        await this.writeRulesUnlocked(
          stored === undefined
            ? [...this.loadedRules, change.rule]
            : this.loadedRules.map((rule) => (rule.id === id ? change.rule : rule)),
        );
      }
      await this.commitLocal({ rules: true, catalog: change.op === "delete" });
      return { ...this.rulesState(), outcome: "saved" as const };
    });
  }

  /**
   * Takes a removed machine or project out of every rule. A rule that named only that target
   * moves to Recently deleted with `reason`. Returns the names of the rules it deleted.
   */
  removeTarget(key: "hosts" | "projects", id: string, reason: string): Promise<string[]> {
    return this.withLock(async () => {
      if (this.blockedReason !== null) return [];
      await this.reloadUnlocked("disk");
      const { kept, dropped } = withoutTarget(this.loadedRules, key, id);
      if (dropped.length === 0 && kept.every((rule, i) => rule === this.loadedRules[i])) return [];
      for (const rule of dropped) await this.trashRule(rule, reason);
      await this.writeRulesUnlocked(kept);
      await this.commitLocal({ rules: true, catalog: dropped.length > 0 });
      return dropped.map((rule) => rule.name || "Untitled rule");
    });
  }

  private async trashRule(rule: Rule, reason?: string): Promise<void> {
    const order = this.loadedRules.findIndex((entry) => entry.id === rule.id);
    await this.trash.write({
      kind: "rule",
      key: rule.id,
      name: rule.name || "Untitled rule",
      at: Date.now(),
      ...(reason === undefined ? {} : { reason }),
      rawBase64: Buffer.from(serializeRuleFile(rule, Math.max(0, order)), "utf8").toString(
        "base64",
      ),
    });
  }

  /** Writes `nextRules` to disk; refuses while blocked. Caller must hold `withLock`. */
  private async writeRulesUnlocked(nextRules: Rule[]): Promise<void> {
    this.assertSourceWritable();
    await writeRulesToDisk({
      sourceDir: this.sourceDir,
      tmpDir: this.tmpDir,
      nextRules,
      validRuleIds: this.validRuleIds,
      manifest: this.currentManifest,
    });
  }

  resolve(threadId: string, session: Session): string | null {
    this.sessions.delete(threadId);
    this.sessions.set(threadId, session);
    if (this.sessions.size > REMEMBERED_SESSIONS) {
      this.sessions.delete(this.sessions.keys().next().value ?? threadId);
    }
    return compose(this.loadedRules, session);
  }

  lastSession(threadId: string): Session | undefined {
    return this.sessions.get(threadId);
  }
}

/**
 * Unified file-backed source of truth under `<dataDir>/plugins/<pluginId>/source/` for
 * global docs (`instructions/*.md`), scoped rules (`rules/*.md`), and skills (`skills/<name>/...`).
 */
export function openSourceStore(bb: BbPluginApi) {
  return new FileSourceStore(bb);
}

export type SourceStore = ReturnType<typeof openSourceStore>;
