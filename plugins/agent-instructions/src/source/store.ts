import { experimental_PluginRpcRefusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { randomBytes } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CatalogChange, CatalogListing, ChangeResult } from "../catalog/contract.ts";
import { editableText, linksInto, pathError } from "../catalog/edit-rules.ts";
import { readOnlyRefusal } from "../shared/block.ts";
import { compose, rulesSchema, type Rule, type RulesState, type Session } from "../shared/rules.ts";
import {
  deleteSyncFileAndPrune,
  ensureSourceFolders,
  isIgnoredEntryName,
  pathExists,
  readSyncFile,
  sameManifest,
  sha256Bytes,
  walkSyncTree,
  writeJsonAtomic,
  writeSyncFileAtomic,
  type SyncManifest,
  type WalkResult,
} from "../sync/paths.ts";
import { applyCatalogChange, type CatalogOpContext } from "./catalog-ops.ts";
import { ITEM_ID_PATTERN, parseDocFile, serializeRuleFile } from "./format.ts";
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
  type LoadedSkill,
  type SourceLogger,
  type TrashMeta,
} from "./loader.ts";
import {
  hasExistingSourceFiles,
  hasLegacyCatalog,
  hasMigrationMarker,
  exportedCatalogSize,
  thinExport,
  type ThinExport,
  openReadOnlySqlite,
  parseLegacyRules,
  readLegacySqlite,
  BACKUP_PREFIX,
  clearRestoreMarker,
  readRestoreMarker,
  removeWithRetry,
  RESTORE_MARKER_FILE,
  STAGE_PREFIX,
  STRAY_PREFIX,
  runMigration,
  type LegacyData,
} from "./migrate.ts";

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

/** Backup and set-aside folders beside `source/`, as absolute paths. */
export type Leftovers = { backups: string[]; strays: string[] };

/** Advice for kept folders only while no block holds: a blocked backup can be the only catalog copy. */
const DELETE_BY_HAND = "inspect them and delete them by hand";

/** The backup and set-aside folders among `entries` of `pluginDir`, as sorted absolute paths. */
function pickLeftovers(pluginDir: string, entries: readonly string[]): Leftovers {
  const pick = (prefix: string) =>
    entries
      .filter((e) => e.startsWith(prefix))
      .sort()
      .map((e) => join(pluginDir, e));
  return { backups: pick(BACKUP_PREFIX), strays: pick(STRAY_PREFIX) };
}

/** One wording for the folders kept beside `source/`, or null when there are none. */
export function formatLeftovers({ backups, strays }: Leftovers, advice: string): string | null {
  const parts = [
    ...(backups.length === 0 ? [] : [`migration backups: ${backups.join(", ")}`]),
    ...(strays.length === 0 ? [] : [`folders set aside by a restore: ${strays.join(", ")}`]),
  ];
  if (parts.length === 0) return null;
  return `Kept beside source/: ${parts.join("; ")}${advice === "" ? "" : `; ${advice}`}`;
}

type MarkerOutcome = {
  blocked: boolean;
  /** The backup the marker accounted for. */
  settled: string | null;
  /** That backup's path when removing it failed. */
  kept: string | null;
  sourcePresent: boolean;
};

type PersistedRevisions = {
  version: 1;
  rulesRevision: number;
  rulesHash: string;
};

const REMEMBERED_SESSIONS = 200;
const WATCH_DEBOUNCE_MS = 150;
const LEGACY_KV_KEY = "state";
const UNCHANGED_RELOAD: ReloadOutcome = {
  changed: false,
  catalogChanged: false,
  rulesChanged: false,
  manifestChanged: false,
};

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

/** Reads legacy SQLite + KV data for one-time migration (read-only). */
async function readLegacyDataFromDisk(
  bb: BbPluginApi,
  legacyDbPath: string,
  options: { lenient?: boolean } = {},
): Promise<LegacyData> {
  let sqliteData: Omit<LegacyData, "rules"> = { docs: [], skills: [], deleted: [] };
  if (await pathExists(legacyDbPath)) {
    const opened = await openReadOnlySqlite(legacyDbPath);
    try {
      sqliteData = readLegacySqlite(opened.db);
    } finally {
      opened.close();
    }
  }
  const rawKv = await bb.storage.kv.get(LEGACY_KV_KEY);
  // parseLegacyRules treats only null/undefined as absent, so falsy junk such as "" or 0 still fails strict parsing.
  const legacyRules = parseLegacyRules(rawKv, {
    lenient: options.lenient,
    onWarning: (msg) => bb.log.warn(msg),
  });
  return { ...sqliteData, rules: legacyRules };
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
  readonly markerPath: string;
  readonly legacyDbPath: string;

  private readonly revisionsPath: string;
  private readonly restorePendingPath: string;
  private readonly trash: TrashStore;
  private readonly caches = createSourceLoadCaches();

  private currentRevision = 0;
  private rulesRevision = 0;
  private persistedRulesHash: string | null = null;
  private booted = false;
  private migrationBlockedReason: string | null = null;
  /**
   * The block reason while source/ cannot be trusted to hold the catalog: an interrupted swap's
   * backup could not be moved back, backups no restore marker names sit beside it, or source/ is
   * missing while data.db remains. Until the operator or a later boot resolves it, nothing may
   * write or reload `source/`: a missing or stray one would publish over the live catalog.
   * `restorePendingPath` journals each swap (see `RestoreMarker`).
   */
  private restoreBlockedReason: string | null = null;
  /**
   * `legacy` when the only copy left is the legacy data.db, which `migrate --apply` exports
   * again; `backup` when a backup or restore marker holds the catalog, which migrate would
   * orphan.
   */
  private restoreBlockKind: "backup" | "legacy" | null = null;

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
    this.markerPath = join(this.pluginDir, "migration.json");
    this.revisionsPath = join(this.pluginDir, "revisions.json");
    this.restorePendingPath = join(this.pluginDir, RESTORE_MARKER_FILE);
    this.legacyDbPath = join(this.pluginDir, "data.db");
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

  /** Serializes an external operation (such as mirror sync or migration) with store mutations. */
  withLock<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Non-null when boot detected an incomplete or failed migration state. */
  migrationBlocked(): string | null {
    return this.migrationBlockedReason;
  }

  publishBlocked(): string | null {
    return this.migrationBlockedReason;
  }

  /** Non-null while edits are refused because source/ may not hold the catalog (see `restoreBlockedReason`). */
  restoreBlocked(): string | null {
    return this.restoreBlockedReason;
  }

  /** True while only data.db is left to restore source/ from, which `migrate --apply` may do. */
  legacyBlocked(): boolean {
    return this.restoreBlockKind === "legacy";
  }

  /** Why `migrate --apply` is refused: a backup or marker holds the catalog it would replace. */
  migrateRefusal(): string | null {
    return this.restoreBlockKind === "backup" ? this.restoreBlockedReason : null;
  }

  /** After `migrate --apply` wrote source/: lifts the publish block, and a block it resolved. */
  clearMigrationBlocked(): void {
    this.migrationBlockedReason = null;
    if (this.restoreBlockKind === "legacy") {
      this.restoreBlockedReason = null;
      this.restoreBlockKind = null;
    }
  }

  /** Backup and set-aside folders beside `source/`, as absolute paths. */
  async leftovers(): Promise<Leftovers> {
    return pickLeftovers(this.pluginDir, await readdir(this.pluginDir).catch(() => []));
  }

  /**
   * Names the folders kept beside `source/`, or null. Advises deleting them only while no
   * block holds; during one, the block's own text says which copy to keep.
   */
  leftoversNote({ backups, strays }: Leftovers): string | null {
    return formatLeftovers(
      { backups, strays },
      this.migrationBlockedReason === null ? DELETE_BY_HAND : "",
    );
  }

  /**
   * After `runMigration` threw while the caller holds the lock: finishes the swap from its
   * restore marker before the watcher can reload a missing `source/`, or blocks.
   */
  async recoverAfterFailedMigration(): Promise<void> {
    await this.recoverFailedSwap();
    if (this.restoreBlockedReason === null) {
      this.restartWatch();
      await this.reloadUnlocked("disk");
    }
  }

  /** Refuses as read-only while source/ may not hold the catalog (see `restoreBlockedReason`). */
  private assertSourceWritable(): void {
    if (this.restoreBlockedReason === null) return;
    throw new experimental_PluginRpcRefusal(readOnlyRefusal(this.restoreBlockedReason));
  }

  /**
   * Blocks writes, reloads, publishing, and mirror sync; a `backup` block also refuses migrate,
   * which a `legacy` block allows. Boot still serves a present `source/` read-only, so agents
   * keep their rules while the operator decides.
   */
  private blockRecovery(reason: string, kind: "backup" | "legacy" = "backup"): void {
    this.restoreBlockedReason = reason;
    this.restoreBlockKind = kind;
    this.migrationBlockedReason = reason;
    this.bb.log.error(reason);
  }

  /** Moves `backup` back to `source/`, setting `source/` found there aside rather than deleting it. */
  private async restoreBackup(backup: string, sourcePresent: boolean): Promise<boolean> {
    try {
      if (sourcePresent) {
        const stray = join(this.pluginDir, `${STRAY_PREFIX}${randomBytes(6).toString("hex")}`);
        await rename(this.sourceDir, stray);
        this.bb.log.warn(`moved source/ created while its restore was pending to ${stray}`);
      }
      await rename(join(this.pluginDir, backup), this.sourceDir);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // The marker stays, so the next boot retries this restore.
      this.blockRecovery(
        `source/ awaits restore from the interrupted migration backup ${join(this.pluginDir, backup)}, which failed: ${msg}. ` +
          `Publishing, mirror sync, and edits stay blocked so the backup is kept; reload the plugin to retry, or move the backup to ${this.sourceDir} and reload.`,
      );
      return false;
    }
    await clearRestoreMarker(this.restorePendingPath);
    return true;
  }

  /**
   * Finishes an interrupted migration swap, on boot and after a failed swap. Only the restore
   * marker authorises moving or deleting a backup: `restore` moves it back to `source/`, `drop`
   * deletes it beside the committed `source/`. A backup no marker names is never restored or
   * deleted; it blocks until the operator keeps one copy and reloads.
   */
  private async recoverInterruptedMigrationDirs(): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.pluginDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.startsWith(STAGE_PREFIX)) {
        await rm(join(this.pluginDir, entry), { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
    }
    const backups = entries.filter((e) => e.startsWith(BACKUP_PREFIX)).sort();
    const outcome = await this.applyRestoreMarker(backups, await pathExists(this.sourceDir));
    if (outcome.blocked) return;
    const unnamed = backups.filter((b) => b !== outcome.settled);
    // Only a marker that acted can have set source/ aside, so only then read the folder again.
    const strays = (
      outcome.settled === null ? pickLeftovers(this.pluginDir, entries) : await this.leftovers()
    ).strays;
    this.reportLeftovers(
      unnamed.map((b) => join(this.pluginDir, b)),
      strays,
      outcome,
    );
  }

  /** Carries out the restore marker. */
  private async applyRestoreMarker(
    backups: readonly string[],
    sourcePresent: boolean,
  ): Promise<MarkerOutcome> {
    const marker = await readRestoreMarker(this.restorePendingPath);
    const none: MarkerOutcome = { blocked: false, settled: null, kept: null, sourcePresent };
    if (marker === null) return none;
    if (marker === "unreadable") {
      // Without it every backup counts as unnamed, which blocks rather than loses data.
      this.bb.log.warn(
        `cleared ${this.restorePendingPath}: it could not be read as a restore marker, so any backup beside source/ is left for you to resolve`,
      );
      await clearRestoreMarker(this.restorePendingPath);
      return none;
    }
    const named = marker.backup;
    const namedPath = join(this.pluginDir, named);
    if (!backups.includes(named)) {
      // Its restore or removal finished; only removing the marker did not.
      await clearRestoreMarker(this.restorePendingPath);
      return none;
    }
    if (marker.state === "restore") {
      if (!(await this.restoreBackup(named, sourcePresent))) return { ...none, blocked: true };
      return { blocked: false, settled: named, kept: null, sourcePresent: true };
    }
    if (!sourcePresent) {
      // The swap committed, then its new source/ went missing: the backup is the only copy left.
      this.blockRecovery(
        `source/ is missing although its last migration committed (${this.restorePendingPath} marks ${namedPath} for removal). ` +
          `That backup holds the catalog from before the migration and is kept. Publishing, mirror sync, and edits stay blocked. ` +
          `To restore it, move ${namedPath} to ${this.sourceDir} and reload the plugin. ` +
          `To start empty instead, delete ${namedPath} and ${this.restorePendingPath}, move ${this.legacyDbPath} (if present) out of ${this.pluginDir}, and reload the plugin.`,
      );
      return { ...none, blocked: true };
    }
    if (!(await removeWithRetry(namedPath))) {
      return { blocked: false, settled: named, kept: namedPath, sourcePresent };
    }
    await clearRestoreMarker(this.restorePendingPath);
    return { blocked: false, settled: named, kept: null, sourcePresent };
  }

  /** Blocks on backups no marker names, and names every folder kept beside source/. */
  private reportLeftovers(
    unnamed: readonly string[],
    strays: string[],
    { sourcePresent, kept }: MarkerOutcome,
  ): void {
    if (unnamed.length > 0) {
      const listed = formatLeftovers({ backups: [...unnamed], strays }, "");
      this.blockRecovery(
        sourcePresent
          ? `Interrupted migration backups sit beside source/ in ${this.pluginDir}, and no ${RESTORE_MARKER_FILE} says which copy holds the catalog. ${listed}. ` +
              `Nothing is restored or deleted automatically, so publishing, mirror sync, and edits stay blocked; agents keep source/'s rules meanwhile. ` +
              `Keep the right copy: delete the backups to keep source/, or move ${this.sourceDir} away, move one backup to ${this.sourceDir}, and delete the rest; then reload the plugin.`
          : `source/ is missing, and no ${RESTORE_MARKER_FILE} names which interrupted migration backup in ${this.pluginDir} to restore. ${listed}. ` +
              `Nothing is restored automatically, so publishing, mirror sync, and edits stay blocked. ` +
              `Move the right backup to ${this.sourceDir}, delete the rest, and reload the plugin. ` +
              `To start empty instead, delete every backup, move ${this.legacyDbPath} (if present) out of ${this.pluginDir}, and reload the plugin.`,
      );
      return;
    }
    const note = formatLeftovers(
      { backups: kept === null ? [] : [kept], strays },
      kept === null ? DELETE_BY_HAND : "removing the backup failed, and the next boot retries",
    );
    if (note !== null) this.bb.log.warn(note);
  }

  /** The step that starts empty while only data.db is left: it then holds nothing to restore. */
  startEmptyStep(): string {
    return `move ${this.legacyDbPath} out of ${this.pluginDir} and reload the plugin`;
  }

  /** Why re-exporting `data` would thin the published catalog (see `thinExport`), or null. */
  async thinExport(data: LegacyData): Promise<ThinExport | null> {
    return thinExport(data, this.legacyDbPath, await exportedCatalogSize(this.markerPath));
  }

  /** False when legacy KV rules are stored but cannot be parsed, which strict `migrate` refuses. */
  async legacyRulesReadable(): Promise<boolean> {
    try {
      parseLegacyRules(await this.bb.storage.kv.get(LEGACY_KV_KEY));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Blocks when source/ is missing although it was exported from a data.db still here: creating
   * an empty source/ would publish an empty catalog over the published one. The advice offers
   * `migrate --apply` only when data.db holds docs or skills to export (legacy KV rules alone
   * don't qualify); the operator starts empty by moving data.db away.
   */
  private async blockIfOnlyLegacyLeft(): Promise<void> {
    if (await pathExists(this.sourceDir)) return;
    if (!(await hasMigrationMarker(this.markerPath))) return;
    if (!(await pathExists(this.legacyDbPath))) return;
    const db = this.legacyDbPath;
    const held =
      "Publishing, mirror sync, and edits stay blocked so an empty catalog never replaces the published one.";
    const startEmpty = this.startEmptyStep();
    let thin: ThinExport | null;
    try {
      thin = await this.thinExport(await this.readLegacyData({ lenient: true }));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      thin = {
        reason: `${db} cannot be read (${msg}), so there is no catalog to export from it`,
        rules: 0,
      };
    }
    // Strict `migrate --apply` refuses unreadable KV rules; inside this block `--force` skips them.
    const exportCommand = (await this.legacyRulesReadable())
      ? "Run `bb agent-instructions migrate --apply` to export it again"
      : "The legacy rules saved before the migration cannot be read, so run `bb agent-instructions migrate --apply --force` to export it again without them";
    this.blockRecovery(
      thin === null
        ? `source/ is missing, and ${db} still holds the catalog it was exported from. ${held} ` +
            `${exportCommand}; changes made after that export are not in data.db. ` +
            `To start empty instead, ${startEmpty}.`
        : `source/ is missing, and ${thin.reason}. ${held} To start empty, ${startEmpty}.` +
            (thin.rules > 0
              ? " To restore only those rules anyway, run `bb agent-instructions migrate --apply --force`."
              : ""),
      "legacy",
    );
  }

  /** Loads a present `source/` once, read-only, while recovery is blocked. */
  private async loadBlockedSnapshot(): Promise<void> {
    if (!(await pathExists(this.sourceDir))) return;
    try {
      await this.loadPersistedRevisions();
      await this.reloadUnlocked("local", undefined, { whileBlocked: true });
    } catch (error) {
      this.bb.log.warn(
        `could not read source/ while recovery is blocked: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** After a swap threw: finishes it from a `restore` marker, which only a swap that moved source/ aside leaves. */
  private async recoverFailedSwap(): Promise<void> {
    const marker = await readRestoreMarker(this.restorePendingPath);
    if (marker !== null && marker !== "unreadable" && marker.state === "restore") {
      await this.recoverInterruptedMigrationDirs();
    }
  }

  private async loadPersistedRevisions(): Promise<void> {
    const persisted = await readPersistedRevisions(this.revisionsPath);
    if (persisted) {
      this.rulesRevision = persisted.rulesRevision;
      this.persistedRulesHash = persisted.rulesHash;
    }
  }

  /** Loads the source folder (auto-migrating once if legacy data exists and source is empty). */
  async load(): Promise<void> {
    await this.withLock(async () => {
      await this.recoverInterruptedMigrationDirs();
      if (this.restoreBlockedReason === null) await this.blockIfOnlyLegacyLeft();
      if (this.restoreBlockedReason !== null) {
        // Serve a present source/ read-only so agents keep their rules; never create one.
        await this.loadBlockedSnapshot();
        this.booted = true;
        return;
      }
      await ensureSourceFolders(this.sourceDir);
      await this.loadPersistedRevisions();
      await this.maybeAutoMigrate();
      await this.reloadUnlocked("local");
      this.booted = true;
    });
  }

  private async maybeAutoMigrate(): Promise<void> {
    if (await hasMigrationMarker(this.markerPath)) {
      this.migrationBlockedReason = null;
      return;
    }
    const hasFiles = await hasExistingSourceFiles(this.sourceDir);
    let legacy: LegacyData;
    try {
      legacy = await this.readLegacyData({ lenient: true });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      // Block publishing and mirror sync unconditionally whether source/ is empty or partial,
      // so an unreadable/corrupt legacy DB never unlinks existing published skills or AGENTS.md.
      this.migrationBlockedReason = `Failed to read legacy catalog/rules during startup migration: ${msg}`;
      this.bb.log.error(this.migrationBlockedReason);
      return;
    }
    if (!hasLegacyCatalog(legacy)) return;

    if (hasFiles) {
      // Partial source/ exists alongside unmigrated legacy data with no migration.json!
      // Refuse silent truncation of published user-tier catalog; let operator run `migrate`.
      this.migrationBlockedReason =
        "Partial source/ folder found alongside unmigrated legacy data without migration.json. " +
        "Skipping automatic publish to prevent catalog truncation; run `bb agent-instructions migrate` to inspect or `bb agent-instructions migrate --apply --force` to complete migration.";
      this.bb.log.error(this.migrationBlockedReason);
      return;
    }

    try {
      const report = await runMigration({
        data: legacy,
        targetDir: this.sourceDir,
        tmpDir: this.tmpDir,
        markerPath: this.markerPath,
        apply: true,
      });
      this.migrationBlockedReason = null;
      for (const warning of report.plan.warnings) this.bb.log.warn(`migration: ${warning}`);
      if (report.backupLeft !== undefined) {
        this.bb.log.warn(
          `migration: could not remove the replaced folder's backup ${report.backupLeft}; the next boot retries`,
        );
      }
      this.bb.log.info(
        `migrated legacy catalog to ${this.sourceDir}: ${report.plan.docs.length} docs, ${report.plan.rules.length} rules, ${report.plan.skills.length} skills (${report.verification.skillFilesChecked} files)`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.migrationBlockedReason = `Startup migration failed: ${msg}`;
      this.bb.log.error(this.migrationBlockedReason);
      await this.recoverFailedSwap();
    }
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

  /**
   * Re-attaches `fs.watch` to `sourceDir`'s new inode after an atomic directory swap, or starts
   * it when a block kept boot from starting it.
   */
  restartWatch(): void {
    if (this.disposed) return;
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    this.watcher?.close();
    this.watcher = null;
    this.diskDirty = true;
    this.startWatch();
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
    // Blocked recovery serves only the read-only snapshot boot took; a walk could pick up a
    // missing or stray source/.
    if (this.restoreBlockedReason !== null && options.whileBlocked !== true) {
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
    const { rules: nextRules, validRuleIds: nextValidRuleIds } = await loadRules(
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
      { docs: this.loadedDocs, skills: this.loadedSkills, conflicts: this.loadedConflicts },
      { docs: nextDocs, skills: nextSkills, conflicts: nextConflicts },
      trashChanged,
    );

    this.currentManifest = walked.manifest;
    this.loadedDocs = nextDocs;
    this.loadedSkills = nextSkills;
    this.loadedRules = nextRules;
    this.validRuleIds = nextValidRuleIds;
    this.loadedConflicts = nextConflicts;
    this.deleted = nextTrash;

    if (catalogChanged) this.currentRevision++;
    if (rulesChanged) {
      this.rulesRevision++;
      this.persistedRulesHash = nextRulesHash;
      // A blocked store writes nothing to disk, its revision bookkeeping included.
      if (this.restoreBlockedReason === null)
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

  /** Reads legacy SQLite + KV data (read-only) for `migrate` CLI. */
  readLegacyData(options: { lenient?: boolean } = {}): Promise<LegacyData> {
    return readLegacyDataFromDisk(this.bb, this.legacyDbPath, options);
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
      deleted: this.deleted.map((d) => ({ kind: d.kind, key: d.key, name: d.name, at: d.at })),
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

  /** `blocked` while publishing is blocked, plus `readOnly` while edits are refused too. */
  private blockState(): { blocked?: string; readOnly?: boolean } {
    return {
      ...(this.migrationBlockedReason === null ? {} : { blocked: this.migrationBlockedReason }),
      ...(this.restoreBlockedReason === null ? {} : { readOnly: true }),
    };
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

  /** Writes `nextRules` to disk; refuses while `source/` awaits restore. Caller must hold `withLock`. */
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
 * Unified file-backed source of truth under `<dataDir>/plugins/<pluginId>/source/`.
 * Replaces SQLite (`data.db`) and KV (`state`) as the authoritative store for
 * global docs (`instructions/*.md`), scoped rules (`rules/*.md`), and skills (`skills/<name>/...`).
 */
export function openSourceStore(bb: BbPluginApi) {
  return new FileSourceStore(bb);
}

export type SourceStore = ReturnType<typeof openSourceStore>;
