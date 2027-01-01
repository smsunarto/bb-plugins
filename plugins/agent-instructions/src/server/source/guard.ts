import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathExists } from "../../files/json.ts";

const MIGRATION_MARKER_FILE = "migration.json";
const LEGACY_DB_FILE = "data.db";
const BACKUP_PREFIX = ".source-backup-";
const RESTORE_MARKER_FILE = "restore-pending.json";
const GUARD_HELD =
  "Publishing, mirror sync, and edits stay blocked so an empty or wrong catalog never replaces the published one.";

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

/**
 * Why publishing `sourceDir` could replace the published catalog with an empty
 * or wrong one, or null. It only looks at which files are there: it never reads
 * `data.db` or `restore-pending.json`, and never moves or deletes a leftover.
 * - Leftover backup folders (`.source-backup-*`) or a restore marker
 *   (`restore-pending.json`) block until the operator resolves them.
 * - A `data.db` without both `source/` and `migration.json` blocks without
 *   creating `source/`.
 */
export async function sourceProblem(pluginDir: string, sourceDir: string): Promise<string | null> {
  const entries = await readdir(pluginDir).catch((): string[] => []);
  const sourcePresent = await pathExists(sourceDir);
  const legacyDbPath = join(pluginDir, LEGACY_DB_FILE);
  const restorePendingPath = join(pluginDir, RESTORE_MARKER_FILE);
  const hasRestoreMarker = entries.includes(RESTORE_MARKER_FILE);
  const backups = entries
    .filter((e) => e.startsWith(BACKUP_PREFIX))
    .sort()
    .map((e) => join(pluginDir, e));

  if (backups.length > 0) {
    return backupGuardMessage({
      pluginDir: pluginDir,
      sourceDir: sourceDir,
      legacyDbPath,
      restorePendingPath,
      backups,
      sourcePresent,
      hasRestoreMarker,
    });
  }

  if (hasRestoreMarker) {
    return sourcePresent
      ? `A leftover restore marker (${restorePendingPath}) sits beside source/ in ${pluginDir}. ${GUARD_HELD} ` +
          `Agents keep source/'s rules meanwhile. ` +
          `Confirm ${sourceDir} holds the right catalog, delete ${restorePendingPath}, and reload the plugin.`
      : `source/ is missing in ${pluginDir}, and a leftover restore marker (${restorePendingPath}) is present. ${GUARD_HELD} ` +
          `To put source/ back, restore ${sourceDir} from a backup or another machine's mirror, delete ${restorePendingPath}, and reload the plugin. ` +
          `To start empty on purpose, delete ${restorePendingPath}, move ${legacyDbPath} (if present) out of ${pluginDir}, and reload the plugin.`;
  }

  if (!(await pathExists(legacyDbPath))) return null;
  const markerPath = join(pluginDir, MIGRATION_MARKER_FILE);
  const hasMigrationMarker = await pathExists(markerPath);
  if (sourcePresent && hasMigrationMarker) return null;

  if (sourcePresent) {
    return (
      `source/ sits beside ${legacyDbPath} in ${pluginDir}, so boot cannot confirm source/ holds the complete catalog. ${GUARD_HELD} ` +
      `Agents keep source/'s rules meanwhile. ` +
      `Confirm ${sourceDir} holds the right catalog, move ${legacyDbPath} out of ${pluginDir}, and reload the plugin. ` +
      `If ${sourceDir} is empty or not the right catalog, restore ${sourceDir} from a backup or another machine's mirror first, then move ${legacyDbPath} out of ${pluginDir} and reload the plugin.`
    );
  }

  const legacyList = hasMigrationMarker ? `${markerPath} and ${legacyDbPath}` : legacyDbPath;
  const verb = hasMigrationMarker ? "are" : "is";
  const moveDbIfUnmarked = hasMigrationMarker ? "" : `, move ${legacyDbPath} out of ${pluginDir},`;
  return (
    `source/ is missing in ${pluginDir}, while ${legacyList} ${verb} still present. ` +
    `Publishing, mirror sync, and edits stay blocked so an empty catalog never replaces the published one. ` +
    `To put source/ back, restore ${sourceDir} from a backup or another machine's mirror${moveDbIfUnmarked} and reload the plugin. ` +
    `To start empty on purpose, move ${legacyDbPath} out of ${pluginDir} and reload the plugin.`
  );
}
