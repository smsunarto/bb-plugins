import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { CatalogListing, FileTarget } from "../../contract/catalog.ts";
import type { Block } from "../../core/block.ts";
import { editableText, linksInto, pathError } from "../../core/edit-rules.ts";
import { rulesSchema, type Rule, type RulesState } from "../../core/rules.ts";
import { ITEM_ID_PATTERN, parseDocFile, serializeRuleFile } from "../../core/source-format.ts";
import {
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
import { messageOf } from "../plugin-api.ts";
import { sourceProblem } from "./guard.ts";
import {
  createSourceLoadCaches,
  loadSource,
  readSkillFileBuffers,
  sameCatalog,
  type LoadedSkill,
  type LoadedSource,
  type SourceLogger,
} from "./loader.ts";
import { hasTrashChanged, TrashStore, type TrashMeta } from "./trash.ts";

/** What a read of the folder found different from the one before. */
export type SourceChanges = {
  catalogChanged: boolean;
  rulesChanged: boolean;
  manifestChanged: boolean;
};

const UNCHANGED: SourceChanges = {
  catalogChanged: false,
  rulesChanged: false,
  manifestChanged: false,
};

const emptyManifest = () => Object.create(null) as SyncManifest;

/** One rules revision outlives restarts, so an editor left open cannot save over newer rules. */
type StoredRevision = { version: 1; rulesRevision: number; rulesHash: string };

async function readStoredRevision(path: string) {
  try {
    const stored = JSON.parse(await readFile(path, "utf8")) as StoredRevision;
    if (stored.version === 1 && Number.isInteger(stored.rulesRevision) && stored.rulesRevision >= 0)
      return {
        rulesRevision: stored.rulesRevision,
        rulesHash: typeof stored.rulesHash === "string" ? stored.rulesHash : null,
      };
  } catch {
    // No revision stored yet.
  }
  return null;
}

/**
 * The source folder under `<dataDir>/plugins/<pluginId>/source/`: global docs
 * (`instructions/*.md`), scoped rules (`rules/*.md`), and skills
 * (`skills/<name>/…`), as last read from disk.
 *
 * The plain methods answer from memory. The async ones read or write the disk
 * and take no lock: `SourceStore` runs them one at a time.
 */
export class SourceFolder {
  readonly pluginDir: string;
  readonly sourceDir: string;
  readonly tmpDir: string;
  readonly trash: TrashStore;

  private readonly log: SourceLogger;
  private readonly revisionsPath: string;
  private readonly caches = createSourceLoadCaches();

  private problem: string | null = null;
  private booted = false;
  private rulesHash: string | null = null;
  private walk: WalkResult = {
    manifest: emptyManifest(),
    symlinks: [],
    tooLarge: [],
    truncated: false,
  };
  /** The manifest `loaded` was read from. `walk` can be newer when it hit the size limit. */
  private currentManifest = emptyManifest();
  private loaded: LoadedSource = {
    docs: [],
    skills: [],
    rules: [],
    validRuleIds: new Set(),
    conflicts: [],
    unreadable: [],
  };

  deleted: TrashMeta[] = [];
  revision = 0;
  rulesRevision = 0;

  constructor({ pluginDir, log }: { pluginDir: string; log: SourceLogger }) {
    this.pluginDir = pluginDir;
    this.log = log;
    this.sourceDir = join(pluginDir, "source");
    this.tmpDir = join(pluginDir, ".tmp");
    this.revisionsPath = join(pluginDir, "revisions.json");
    this.trash = new TrashStore(join(pluginDir, "trash"), this.tmpDir);
  }

  /** Looks for a reason not to use the folder, and creates it when there is none. */
  async prepare(): Promise<void> {
    this.problem = await sourceProblem(this.pluginDir, this.sourceDir);
    if (this.problem === null) await ensureSourceFolders(this.sourceDir);
    else this.log.error(this.problem);
  }

  /** The first read. A blocked folder is read this once, so agents keep the rules it has. */
  async boot(): Promise<void> {
    if (this.problem === null || (await pathExists(this.sourceDir))) {
      const stored = await readStoredRevision(this.revisionsPath);
      if (stored) ({ rulesRevision: this.rulesRevision, rulesHash: this.rulesHash } = stored);
      try {
        await this.read();
      } catch (error) {
        if (this.problem === null) throw error;
        this.log.warn(`could not read source/ while blocked: ${messageOf(error)}`);
      }
    }
    this.booted = true;
  }

  /** Reads what changed on disk. A blocked folder keeps what `boot` read. */
  async reload(): Promise<SourceChanges> {
    return this.problem === null ? this.read() : UNCHANGED;
  }

  private async read(): Promise<SourceChanges> {
    const walk = await walkSyncTree(this.sourceDir, { statCache: this.caches.statCache });
    this.walk = walk;
    if (walk.symlinks.length > 0)
      this.log.warn(`source: skipped symlinks: ${walk.symlinks.slice(0, 10).join(", ")}`);
    if (walk.tooLarge.length > 0)
      this.log.warn(`source: skipped oversized files: ${walk.tooLarge.slice(0, 10).join(", ")}`);
    if (walk.truncated) {
      this.log.warn(
        `source: sync cap reached (${Object.keys(walk.manifest).length} files); keeping previous state to avoid partial truncation`,
      );
      return UNCHANGED;
    }

    const deleted = await this.trash.readMeta(this.deleted);
    const trashChanged = hasTrashChanged(this.deleted, deleted);
    const manifestChanged = !sameManifest(walk.manifest, this.currentManifest);
    // The manifest starts empty, which says nothing about an empty rules folder:
    // every rule may have been removed while the plugin was off.
    const restoring = !this.booted && this.rulesHash !== null;
    if (!manifestChanged && !trashChanged && !restoring) return UNCHANGED;

    const next = await loadSource(this.sourceDir, walk.manifest, this.caches, this.log);
    const rulesHash = sha256Bytes(JSON.stringify(next.rules));
    const rulesChanged =
      rulesHash !== (restoring ? this.rulesHash : sha256Bytes(JSON.stringify(this.loaded.rules)));
    const catalogChanged = trashChanged || !sameCatalog(this.loaded, next);

    this.currentManifest = walk.manifest;
    this.loaded = next;
    this.deleted = deleted;
    if (catalogChanged) this.revision++;
    if (rulesChanged) {
      this.rulesRevision++;
      this.rulesHash = rulesHash;
      // Nothing is written to a blocked folder, this bookkeeping included.
      if (this.problem === null) await this.storeRevision(rulesHash);
    }
    return { catalogChanged, rulesChanged, manifestChanged };
  }

  private async storeRevision(rulesHash: string): Promise<void> {
    const stored: StoredRevision = { version: 1, rulesRevision: this.rulesRevision, rulesHash };
    await writeJsonAtomic(this.revisionsPath, this.tmpDir, stored).catch((error: unknown) =>
      this.log.warn(`failed to persist revisions: ${messageOf(error)}`),
    );
  }

  /** Why publishing, mirror sync, and edits are refused, or null. Only a plugin reload clears it. */
  blocked(): string | null {
    return this.problem;
  }

  block(): Block {
    return this.problem === null ? {} : { blocked: this.problem, readOnly: true };
  }

  manifest(): SyncManifest {
    return { ...this.currentManifest };
  }

  lastWalk(): WalkResult {
    return this.walk;
  }

  docs() {
    return this.loaded.docs;
  }

  rules(): Rule[] {
    return this.loaded.rules;
  }

  rulesState(): RulesState {
    return { revision: this.rulesRevision, rules: this.loaded.rules, ...this.block() };
  }

  skills(): LoadedSkill[] {
    return this.loaded.skills;
  }

  skill(name: string): LoadedSkill | undefined {
    return this.loaded.skills.find((skill) => skill.name === name);
  }

  conflicts(): string[] {
    return this.loaded.conflicts;
  }

  publishable(): LoadedSkill[] {
    return this.loaded.skills.filter((skill) => skill.enabled && skill.valid);
  }

  listing(): Omit<CatalogListing, "published"> {
    const { docs, skills, conflicts, unreadable } = this.loaded;
    return {
      ...this.block(),
      revision: this.revision,
      sourcePath: this.sourceDir,
      conflicts,
      unreadable,
      docs: docs.map(({ id, name, enabled, body, sha256 }) => ({
        id,
        name,
        enabled,
        characters: body.length,
        sha256,
      })),
      skills: skills.map(({ name, description, enabled, treeSha, files }) => ({
        name,
        description,
        enabled,
        treeSha,
        files: files.map(({ path, executable, size, text }) => ({ path, executable, size, text })),
      })),
      deleted: this.deleted.map(({ fileName: _fileName, ...entry }) => entry),
    };
  }

  /** Reads a skill's files; throws once `signal` aborts, between files. */
  async skillFiles(name: string, signal?: AbortSignal) {
    const files = this.skill(name)?.files ?? [];
    return readSkillFileBuffers(this.sourceDir, name, files, signal);
  }

  /** Reads one doc's text or skill file from disk, whatever the last read found. */
  async readFile(target: FileTarget) {
    if ("doc" in target) {
      if (!ITEM_ID_PATTERN.test(target.doc)) return null;
      const raw = await readSyncFile(this.sourceDir, `instructions/${target.doc}.md`);
      const text = raw === null ? null : editableText(raw.bytes);
      if (raw === null || text === null) return null;
      const { body } = parseDocFile(target.doc, text);
      return { bytes: Buffer.from(body, "utf8"), sha256: raw.sha256, executable: false };
    }
    if (pathError(target.path, target.skill) !== null) return null;
    return readSyncFile(this.sourceDir, `skills/${target.skill}/${target.path}`);
  }

  /** What stops working once agents no longer find `target`. */
  async incomingLinks(target: string): Promise<string[]> {
    const others: { name: string; files: { path: string; bytes: Uint8Array }[] }[] = [];
    for (const { name, files } of this.publishable()) {
      if (name === target) continue;
      const texts = files.filter((file) => file.text);
      others.push({ name, files: await readSkillFileBuffers(this.sourceDir, name, texts) });
    }
    return linksInto(target, others).map(
      (file) => `${file} links into ${target}, which agents will no longer find`,
    );
  }

  /**
   * Makes the rule files say `rules`, in order. A file that never parsed stays,
   * so a rule someone is still writing is not lost.
   */
  async writeRules(rules: readonly Rule[]): Promise<void> {
    const validated = rulesSchema.parse(rules);
    const invalid = validated.find((rule) => !ITEM_ID_PATTERN.test(rule.id));
    if (invalid) throw new Error(`Invalid rule id ${JSON.stringify(invalid.id)}`);
    await ensureSourceFolders(this.sourceDir);
    const kept = new Set(validated.map((rule) => rule.id));
    for (const id of this.loaded.validRuleIds)
      if (!kept.has(id)) await deleteSyncFileAndPrune(this.sourceDir, `rules/${id}.md`);
    for (const [order, rule] of validated.entries()) {
      const path = `rules/${rule.id}.md`;
      const bytes = Buffer.from(serializeRuleFile(rule, order), "utf8");
      if (this.currentManifest[path]?.sha256 === sha256Bytes(bytes)) continue;
      await writeSyncFileAtomic(this.sourceDir, this.tmpDir, path, bytes, false);
    }
  }

  /** Copies a rule to Recently deleted. `reason` is for one nobody asked to delete. */
  async trashRule(rule: Rule, reason?: string): Promise<void> {
    const order = this.loaded.rules.findIndex((entry) => entry.id === rule.id);
    const text = serializeRuleFile(rule, Math.max(0, order));
    await this.trash.write({
      kind: "rule",
      key: rule.id,
      name: rule.name || "Untitled rule",
      at: Date.now(),
      ...(reason === undefined ? {} : { reason }),
      rawBase64: Buffer.from(text, "utf8").toString("base64"),
    });
  }
}

export const openSourceFolder = (options: { pluginDir: string; log: SourceLogger }) =>
  new SourceFolder(options);
