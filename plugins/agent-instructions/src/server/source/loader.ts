import { editableText } from "../../core/edit-rules.ts";
import { parseFrontmatter, SKILL_NAME_PATTERN } from "../../core/skill-rules.ts";
import { treeSha } from "../../core/tree-sha.ts";
import type { Rule } from "../../core/rules.ts";
import type { SyncManifest } from "../../core/sync-paths.ts";
import { readSyncFile, type WalkStatCache } from "../../files/sync-tree.ts";
import {
  compareOrdered,
  ITEM_ID_PATTERN,
  parseDocFile,
  parseRuleFile,
  type ParsedDoc,
} from "../../core/source-format.ts";

export type SourceLogger = {
  warn(message: string): void;
  info(message: string): void;
  error(message: string): void;
};

export type LoadedDoc = ParsedDoc & {
  /** SHA-256 of the raw file on disk, used for CAS conflict detection. */
  sha256: string;
  size: number;
};

/** Metadata-only representation kept in RAM; raw skill bytes are read on demand from disk. */
export type LoadedSkillFile = {
  path: string;
  executable: boolean;
  sha256: string;
  size: number;
  text: boolean;
};

export type LoadedSkill = {
  name: string;
  description: string;
  enabled: boolean;
  valid: boolean;
  error?: string;
  treeSha: string;
  files: LoadedSkillFile[];
};

type LoadedRuleEntry = {
  id: string;
  order: number | undefined;
  rule: Rule;
};

type SkillFileMeta = {
  sha256: string;
  executable: boolean;
  size: number;
  text: boolean;
};

type SkillHeader = {
  description: string;
  valid: boolean;
  error?: string;
};

export type SkillFileBuffer = {
  path: string;
  executable: boolean;
  sha256: string;
  bytes: Buffer;
};

/** Digest-keyed cache so unchanged files skip disk reads and re-parsing across reloads. */
class ShaCache<T> {
  private readonly entries = new Map<string, { digest: string; value: T }>();

  get(key: string, digest: string): { hit: true; value: T } | { hit: false } {
    const entry = this.entries.get(key);
    if (entry && entry.digest === digest) return { hit: true, value: entry.value };
    return { hit: false };
  }

  set(key: string, digest: string, value: T): void {
    this.entries.set(key, { digest, value });
  }

  prune(keep: (key: string) => boolean): void {
    for (const key of this.entries.keys()) {
      if (!keep(key)) this.entries.delete(key);
    }
  }
}

/** A rule file nothing can follow, and why. */
interface UnreadableRule {
  path: string;
  error: string;
}

export type SourceLoadCaches = {
  statCache: WalkStatCache;
  docCache: ShaCache<LoadedDoc | null>;
  ruleCache: ShaCache<LoadedRuleEntry | UnreadableRule>;
  skillFileMetaCache: ShaCache<SkillFileMeta>;
  skillHeaderCache: ShaCache<SkillHeader>;
};

export function createSourceLoadCaches(): SourceLoadCaches {
  return {
    statCache: new Map(),
    docCache: new ShaCache(),
    ruleCache: new ShaCache(),
    skillFileMetaCache: new ShaCache(),
    skillHeaderCache: new ShaCache(),
  };
}

export async function readSkillFileBuffers(
  sourceDir: string,
  skillName: string,
  files: readonly LoadedSkillFile[],
  signal?: AbortSignal,
): Promise<SkillFileBuffer[]> {
  const out: SkillFileBuffer[] = [];
  for (const f of files) {
    signal?.throwIfAborted();
    const read = await readSyncFile(sourceDir, `skills/${skillName}/${f.path}`);
    if (!read) continue;
    out.push({
      path: f.path,
      executable: read.executable,
      sha256: read.sha256,
      bytes: read.bytes,
    });
  }
  return out;
}

type PartitionedPaths = {
  docPaths: string[];
  rulePaths: string[];
  skillPaths: string[];
  conflicts: string[];
};

function partitionManifestPaths(manifest: SyncManifest): PartitionedPaths {
  const docPaths: string[] = [];
  const rulePaths: string[] = [];
  const skillPaths: string[] = [];
  const conflicts: string[] = [];
  const sorted = Object.keys(manifest).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  for (const relPath of sorted) {
    const slash = relPath.indexOf("/");
    const root = slash === -1 ? relPath : relPath.slice(0, slash);
    if (root === "conflicts") conflicts.push(relPath);
    else if (root === "instructions") docPaths.push(relPath);
    else if (root === "rules") rulePaths.push(relPath);
    else if (root === "skills") skillPaths.push(relPath);
  }
  return { docPaths, rulePaths, skillPaths, conflicts };
}

async function loadDocs(
  sourceDir: string,
  docPaths: readonly string[],
  manifest: SyncManifest,
  cache: ShaCache<LoadedDoc | null>,
  log: SourceLogger,
): Promise<LoadedDoc[]> {
  const nextDocs: LoadedDoc[] = [];
  for (const relPath of docPaths) {
    const segments = relPath.split("/");
    if (segments.length !== 2 || !segments[1]!.endsWith(".md")) continue;
    const id = segments[1]!.slice(0, -3);
    if (!ITEM_ID_PATTERN.test(id)) {
      log.warn(`source: ignoring doc with unsupported filename ${relPath}`);
      continue;
    }
    const digest = manifest[relPath]!;
    const cached = cache.get(relPath, digest.sha256);
    if (cached.hit) {
      if (cached.value) nextDocs.push(cached.value);
      continue;
    }
    const file = await readSyncFile(sourceDir, relPath);
    if (!file) continue;
    const text = editableText(file.bytes);
    if (text === null) {
      log.warn(`source: ignoring non-UTF8 doc ${relPath}`);
      cache.set(relPath, file.sha256, null);
      continue;
    }
    const parsed = parseDocFile(id, text);
    const loaded: LoadedDoc = { ...parsed, sha256: file.sha256, size: file.bytes.length };
    cache.set(relPath, file.sha256, loaded);
    nextDocs.push(loaded);
  }
  nextDocs.sort(compareOrdered);
  return nextDocs;
}

async function loadRules(
  sourceDir: string,
  rulePaths: readonly string[],
  manifest: SyncManifest,
  cache: ShaCache<LoadedRuleEntry | UnreadableRule>,
  log: SourceLogger,
): Promise<{ rules: Rule[]; validRuleIds: Set<string>; unreadable: UnreadableRule[] }> {
  const nextRulesWithOrder: LoadedRuleEntry[] = [];
  const nextValidRuleIds = new Set<string>();
  const unreadable: UnreadableRule[] = [];
  const take = (entry: LoadedRuleEntry | UnreadableRule) => {
    if ("error" in entry) unreadable.push(entry);
    else {
      nextRulesWithOrder.push(entry);
      nextValidRuleIds.add(entry.id);
    }
  };
  for (const relPath of rulePaths) {
    const segments = relPath.split("/");
    if (segments.length !== 2 || !segments[1]!.endsWith(".md")) continue;
    const id = segments[1]!.slice(0, -3);
    const digest = manifest[relPath]!;
    const cached = cache.get(relPath, digest.sha256);
    if (cached.hit) {
      take(cached.value);
      continue;
    }
    const file = await readSyncFile(sourceDir, relPath);
    if (!file) continue;
    const text = editableText(file.bytes);
    const parsed =
      text === null ? { error: "The file is not UTF-8 text." } : parseRuleFile(id, text);
    if ("error" in parsed) log.warn(`source: skipping invalid rule ${relPath}: ${parsed.error}`);
    const entry: LoadedRuleEntry | UnreadableRule =
      "error" in parsed
        ? { path: relPath, error: parsed.error }
        : { id, order: parsed.order, rule: parsed.rule };
    cache.set(relPath, file.sha256, entry);
    take(entry);
  }
  nextRulesWithOrder.sort(compareOrdered);
  return {
    rules: nextRulesWithOrder.map((r) => r.rule),
    validRuleIds: nextValidRuleIds,
    unreadable,
  };
}

function skillFileDigest(sha256: string, executable: boolean): string {
  return `${sha256}:${executable ? "1" : "0"}`;
}

async function parseSkillHeader(
  sourceDir: string,
  name: string,
  skillFile: LoadedSkillFile | undefined,
): Promise<SkillHeader> {
  if (!SKILL_NAME_PATTERN.test(name)) {
    return {
      description: "",
      valid: false,
      error: `${JSON.stringify(name)} is not a valid bb skill name`,
    };
  }
  if (!skillFile) {
    return { description: "", valid: false, error: "Missing or non-UTF8 SKILL.md" };
  }
  const rawSkill = await readSyncFile(sourceDir, `skills/${name}/SKILL.md`);
  const text = rawSkill ? editableText(rawSkill.bytes) : null;
  if (text === null) {
    return { description: "", valid: false, error: "Missing or non-UTF8 SKILL.md" };
  }
  const fm = parseFrontmatter(text);
  if ("error" in fm) {
    return { description: "", valid: false, error: `SKILL.md: ${fm.error}` };
  }
  if (fm.name !== name) {
    return {
      description: "",
      valid: false,
      error: `SKILL.md declares name ${fm.name}; expected ${name}`,
    };
  }
  return { description: fm.description, valid: true };
}

async function loadSkillHeader(
  sourceDir: string,
  name: string,
  skillFile: LoadedSkillFile | undefined,
  cache: ShaCache<SkillHeader>,
  log: SourceLogger,
): Promise<SkillHeader> {
  if (skillFile) {
    const cached = cache.get(name, skillFile.sha256);
    if (cached.hit) return cached.value;
  }
  const header = await parseSkillHeader(sourceDir, name, skillFile);
  if (header.error) log.warn(`source: skill ${name} not publishable: ${header.error}`);
  if (skillFile) cache.set(name, skillFile.sha256, header);
  return header;
}

async function collectSkillFiles(
  sourceDir: string,
  skillPaths: readonly string[],
  manifest: SyncManifest,
  fileMetaCache: ShaCache<SkillFileMeta>,
): Promise<{
  skillFilesByName: Map<string, LoadedSkillFile[]>;
  disabledSkills: Set<string>;
}> {
  const skillFilesByName = new Map<string, LoadedSkillFile[]>();
  const disabledSkills = new Set<string>();

  for (const relPath of skillPaths) {
    const segments = relPath.split("/");
    if (segments.length < 3) continue;
    const skillName = segments[1]!;
    const innerPath = segments.slice(2).join("/");
    if (innerPath === ".disabled") {
      disabledSkills.add(skillName);
      continue;
    }
    const digest = manifest[relPath]!;
    const cached = fileMetaCache.get(relPath, skillFileDigest(digest.sha256, digest.executable));
    let meta: SkillFileMeta;
    if (cached.hit) {
      meta = cached.value;
    } else {
      const file = await readSyncFile(sourceDir, relPath);
      if (!file) continue;
      meta = {
        sha256: file.sha256,
        executable: file.executable,
        size: file.bytes.length,
        text: editableText(file.bytes) !== null,
      };
      fileMetaCache.set(relPath, skillFileDigest(file.sha256, file.executable), meta);
    }
    const list = skillFilesByName.get(skillName) ?? [];
    list.push({
      path: innerPath,
      executable: meta.executable,
      sha256: meta.sha256,
      size: meta.size,
      text: meta.text,
    });
    skillFilesByName.set(skillName, list);
  }
  return { skillFilesByName, disabledSkills };
}

async function loadSkills(
  sourceDir: string,
  skillPaths: readonly string[],
  manifest: SyncManifest,
  fileMetaCache: ShaCache<SkillFileMeta>,
  headerCache: ShaCache<SkillHeader>,
  log: SourceLogger,
): Promise<LoadedSkill[]> {
  const { skillFilesByName, disabledSkills } = await collectSkillFiles(
    sourceDir,
    skillPaths,
    manifest,
    fileMetaCache,
  );
  headerCache.prune((key) => skillFilesByName.has(key));

  const sortedEntries = [...skillFilesByName.entries()].sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const nextSkills: LoadedSkill[] = [];
  for (const [name, files] of sortedEntries) {
    files.sort((a, b) =>
      a.path === "SKILL.md" ? -1 : b.path === "SKILL.md" ? 1 : a.path < b.path ? -1 : 1,
    );
    const skillFile = files.find((f) => f.path === "SKILL.md");
    const header = await loadSkillHeader(sourceDir, name, skillFile, headerCache, log);
    nextSkills.push({
      name,
      description: header.description,
      enabled: !disabledSkills.has(name),
      valid: header.valid,
      ...(header.error ? { error: header.error } : {}),
      treeSha: treeSha(files),
      files,
    });
  }
  return nextSkills;
}

/** What the source folder holds, as last read. */
export type LoadedSource = {
  docs: LoadedDoc[];
  skills: LoadedSkill[];
  rules: Rule[];
  /** Rule files that parsed. Only these are ever deleted for a rule that is gone. */
  validRuleIds: ReadonlySet<string>;
  /** Sync conflict copies waiting for someone to resolve them. */
  conflicts: string[];
  unreadable: UnreadableRule[];
};

/** Reads the files `manifest` lists, skipping those `caches` already parsed at the same hash. */
export async function loadSource(
  sourceDir: string,
  manifest: SyncManifest,
  caches: SourceLoadCaches,
  log: SourceLogger,
): Promise<LoadedSource> {
  const listed = (path: string) => Object.hasOwn(manifest, path);
  caches.docCache.prune(listed);
  caches.ruleCache.prune(listed);
  caches.skillFileMetaCache.prune(listed);
  const { docPaths, rulePaths, skillPaths, conflicts } = partitionManifestPaths(manifest);
  return {
    docs: await loadDocs(sourceDir, docPaths, manifest, caches.docCache, log),
    ...(await loadRules(sourceDir, rulePaths, manifest, caches.ruleCache, log)),
    skills: await loadSkills(
      sourceDir,
      skillPaths,
      manifest,
      caches.skillFileMetaCache,
      caches.skillHeaderCache,
      log,
    ),
    conflicts,
  };
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Whether the listing's docs, skills, conflicts and unreadable rules are the same. */
export function sameCatalog(a: LoadedSource, b: LoadedSource): boolean {
  const docs = ({ docs }: LoadedSource) =>
    docs.map(({ id, name, enabled, sha256 }) => [id, name, enabled, sha256]);
  const skills = ({ skills }: LoadedSource) =>
    skills.map(({ name, enabled, treeSha, description }) => [name, enabled, treeSha, description]);
  return (
    sameJson(a.conflicts, b.conflicts) &&
    sameJson(a.unreadable, b.unreadable) &&
    sameJson(docs(a), docs(b)) &&
    sameJson(skills(a), skills(b))
  );
}
