import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { editableText } from "../catalog/edit-rules.ts";
import { globalText } from "../catalog/publish.ts";
import { treeSha } from "../catalog/tree.ts";
import { ruleSchema, type Rule } from "../shared/rules.ts";
import {
  ensureSourceFolders,
  isIgnoredEntryName,
  isSafeSyncPath,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_FILES,
  MAX_SYNC_TOTAL_BYTES,
  pathExists,
  readSyncFile,
  sha256Bytes,
  SymlinkRefusedError,
  walkSyncTree,
  writeJsonAtomic,
  writeSyncFileAtomic,
} from "../sync/paths.ts";
import {
  compareOrdered,
  ITEM_ID_PATTERN,
  parseDocFile,
  parseRuleFile,
  sanitizeDocId,
  serializeDocFile,
  serializeRuleFile,
} from "./format.ts";

/** Minimal synchronous read-only SQLite interface (works with bun:sqlite and node:sqlite). */
export type ReadOnlySqlite = {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
};

export type LegacyDoc = {
  id: string;
  name: string;
  body: string;
  enabled: boolean;
  position: number;
};

export type LegacySkillFile = {
  path: string;
  executable: boolean;
  sha256: string;
  bytes: Uint8Array;
};

export type LegacySkill = {
  name: string;
  description: string;
  enabled: boolean;
  treeSha: string;
  files: LegacySkillFile[];
};

export type LegacyDeleted = {
  kind: "skill" | "doc";
  key: string;
  name: string;
  at: number;
};

export type LegacyData = {
  docs: LegacyDoc[];
  skills: LegacySkill[];
  rules: Rule[];
  deleted: LegacyDeleted[];
};

/** True when an export of `data` would hold docs, skills, or rules, not an empty catalog. */
export function hasLegacyCatalog(data: LegacyData): boolean {
  return data.docs.length > 0 || data.skills.length > 0 || data.rules.length > 0;
}

/** Why a re-export would empty or thin the published catalog, and how many legacy rules it keeps. */
export type ThinExport = { reason: string; rules: number };

/**
 * Why re-exporting `data` from `dbPath` over a published catalog would empty it, or null when
 * data.db holds docs or skills. Legacy KV rules alone don't count: they would come back while
 * the published docs and skills are removed. `exported` is how many docs and skills the first
 * export held (from migration.json), or null when unknown; none means any published now were
 * added since.
 */
export function thinExport(
  data: LegacyData,
  dbPath: string,
  exported: number | null,
): ThinExport | null {
  if (data.docs.length > 0 || data.skills.length > 0) return null;
  const rules = data.rules.length;
  if (rules === 0) {
    return {
      reason: `${dbPath} holds no docs, skills, or rules, so an export would be empty`,
      rules,
    };
  }
  const removed =
    exported === null
      ? "remove any published docs and skills"
      : exported === 0
        ? "remove any docs and skills added since the migration"
        : "remove the published docs and skills";
  return {
    reason: `${dbPath} holds no docs or skills, so an export would bring back only ${rules} legacy ${rules === 1 ? "rule" : "rules"} and ${removed}`,
    rules,
  };
}

/** How many docs and skills the export that wrote `markerPath` held, or null when unknown. */
export async function exportedCatalogSize(markerPath: string): Promise<number | null> {
  try {
    const marker = JSON.parse(await readFile(markerPath, "utf8")) as unknown;
    if (typeof marker !== "object" || marker === null) return null;
    const docs = Reflect.get(marker, "docs");
    const skills = Reflect.get(marker, "skills");
    return typeof docs === "number" && typeof skills === "number" ? docs + skills : null;
  } catch {
    return null;
  }
}

export type PlannedFile = {
  relPath: string;
  executable: boolean;
  bytes: Uint8Array;
  sha256: string;
};

export type MigrationPlan = {
  docs: { legacyId: string; id: string; relPath: string; name: string; enabled: boolean }[];
  rules: { legacyId: string; id: string; relPath: string; name: string; enabled: boolean }[];
  skills: {
    name: string;
    enabled: boolean;
    fileCount: number;
    treeSha: string;
    expectedTreeSha: string;
    includedPaths: string[];
  }[];
  skippedDeleted: LegacyDeleted[];
  files: PlannedFile[];
  expectedAgentsMdSha256: string | null;
  warnings: string[];
  errors: string[];
};

export type MigrationVerification = {
  ok: boolean;
  docsChecked: number;
  rulesChecked: number;
  skillsChecked: number;
  skillFilesChecked: number;
  agentsMdMatched: boolean;
  mismatches: string[];
};

export type MigrationReport = {
  dryRun: boolean;
  applied: boolean;
  targetDir: string;
  /** A backup of the replaced folder whose removal failed; the next boot retries it. */
  backupLeft?: string;
  plan: Omit<MigrationPlan, "files"> & {
    fileCount: number;
    totalBytes: number;
    skillBytes: number;
  };
  verification: MigrationVerification;
};

function tableExists(db: ReadOnlySqlite, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { ok: number } | undefined;
  return row?.ok === 1;
}

/** Allocates a unique case-insensitive stem <= 80 chars matching `ITEM_ID_PATTERN`. */
function allocateUniqueId(raw: string, used: Set<string>, fallback = "doc"): string {
  const base = sanitizeDocId(raw) || fallback;
  let candidate = base;
  if (used.has(candidate.toLowerCase())) {
    let suffix = 2;
    while (true) {
      const tail = `-${suffix}`;
      const next = `${base.slice(0, 80 - tail.length).replace(/-+$/, "") || fallback}${tail}`;
      if (!used.has(next.toLowerCase())) {
        candidate = next;
        break;
      }
      suffix++;
    }
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

/** Reads legacy catalog docs, skills, skill_files, and tombstones without writing anything. */
export function readLegacySqlite(db: ReadOnlySqlite): Omit<LegacyData, "rules"> {
  const docs: LegacyDoc[] = tableExists(db, "instruction_docs")
    ? (
        db
          .prepare(
            "SELECT id, name, body, enabled, position FROM instruction_docs ORDER BY position, id",
          )
          .all() as { id: string; name: string; body: string; enabled: number; position: number }[]
      ).map((row) => ({
        id: row.id,
        name: row.name,
        body: row.body,
        enabled: row.enabled === 1,
        position: row.position,
      }))
    : [];

  const fileRows = tableExists(db, "skill_files")
    ? (db
        .prepare(
          "SELECT skill, path, executable, sha256, bytes FROM skill_files ORDER BY skill, path",
        )
        .all() as {
        skill: string;
        path: string;
        executable: number;
        sha256: string;
        bytes: Uint8Array;
      }[])
    : [];
  const bySkill = new Map<string, LegacySkillFile[]>();
  for (const row of fileRows) {
    const bytes = new Uint8Array(row.bytes);
    const list = bySkill.get(row.skill) ?? [];
    list.push({
      path: row.path,
      executable: row.executable === 1,
      sha256: row.sha256,
      bytes,
    });
    bySkill.set(row.skill, list);
  }

  const skills: LegacySkill[] = tableExists(db, "skills")
    ? (
        db
          .prepare("SELECT name, description, enabled, tree_sha FROM skills ORDER BY name")
          .all() as { name: string; description: string; enabled: number; tree_sha: string }[]
      ).map((row) => ({
        name: row.name,
        description: row.description,
        enabled: row.enabled === 1,
        treeSha: row.tree_sha,
        files: bySkill.get(row.name) ?? [],
      }))
    : [];

  const deleted: LegacyDeleted[] = tableExists(db, "catalog_deleted")
    ? (db
        .prepare("SELECT kind, key, name, at FROM catalog_deleted ORDER BY at DESC")
        .all() as LegacyDeleted[])
    : [];

  return { docs, skills, deleted };
}

/**
 * Legacy KV payloads used exact-case rule id uniqueness; validate with that schema
 * here so case-insensitive collisions reach `planMigration`'s `allocateUniqueId`.
 */
const legacyRulesSchema = z
  .array(ruleSchema)
  .refine(
    (rules) => new Set(rules.map((r) => r.id)).size === rules.length,
    "rule ids must be unique",
  );

const legacyRulesStateSchema = z.object({
  revision: z.number().int().nonnegative(),
  rules: legacyRulesSchema,
});

/** Parses legacy rules from plugin KV `state` (or `{ rules: [...] }` JSON). */
export function parseLegacyRules(
  raw: unknown,
  options: { lenient?: boolean; onWarning?: (message: string) => void } = {},
): Rule[] {
  if (raw === null || raw === undefined) return [];
  const full = legacyRulesStateSchema.safeParse(raw);
  if (full.success) return full.data.rules;
  if (typeof raw === "object" && "rules" in raw) {
    const withDefaultRev = legacyRulesStateSchema.safeParse({
      revision: 0,
      rules: (raw as { rules: unknown }).rules,
    });
    if (withDefaultRev.success) return withDefaultRev.data.rules;
  }
  if (options.lenient) {
    options.onWarning?.("Ignored unreadable legacy rules payload in KV state");
    return [];
  }
  throw new Error("Unreadable legacy rules payload");
}

type PlanBuilder = {
  errors: string[];
  warnings: string[];
  addFile: (relPath: string, bytes: Uint8Array, executable: boolean) => boolean;
};

type VerificationEntry = { bytes: Uint8Array; executable: boolean; sha256: string };
type EntryReader = (relPath: string) => Promise<VerificationEntry | null>;

function planMigratedDocs(docs: LegacyData["docs"], builder: PlanBuilder): MigrationPlan["docs"] {
  const usedDocIds = new Set<string>();
  const plannedDocs: MigrationPlan["docs"] = [];
  docs.forEach((doc, index) => {
    const id = allocateUniqueId(doc.id, usedDocIds, "doc");
    if (!ITEM_ID_PATTERN.test(id)) {
      builder.errors.push(`Sanitized doc id ${JSON.stringify(id)} fails ITEM_ID_PATTERN`);
      return;
    }
    const cleanName = doc.name.trim().slice(0, 80).trim() || id;
    if (cleanName !== doc.name) {
      builder.warnings.push(
        `Normalized legacy doc ${JSON.stringify(doc.id)} name from ${JSON.stringify(doc.name)} to ${JSON.stringify(cleanName)}`,
      );
    }
    const relPath = `instructions/${id}.md`;
    const serialized = serializeDocFile({
      id,
      name: cleanName,
      enabled: doc.enabled,
      order: index,
      body: doc.body,
      hasFrontmatter: true,
    });
    const bytes = Buffer.from(serialized, "utf8");
    if (editableText(bytes) === null) {
      builder.errors.push(`Doc ${doc.id} contains non-editable binary/NUL bytes`);
      return;
    }
    const roundTrip = parseDocFile(id, serialized);
    if (
      roundTrip.name !== cleanName ||
      roundTrip.enabled !== doc.enabled ||
      roundTrip.order !== index ||
      roundTrip.body !== doc.body
    ) {
      builder.errors.push(`Doc ${doc.id} failed lossless round-trip check`);
    }
    builder.addFile(relPath, bytes, false);
    plannedDocs.push({ legacyId: doc.id, id, relPath, name: cleanName, enabled: doc.enabled });
  });
  return plannedDocs;
}

function planMigratedRules(
  rules: LegacyData["rules"],
  builder: PlanBuilder,
): MigrationPlan["rules"] {
  const usedRuleIds = new Set<string>();
  const plannedRules: MigrationPlan["rules"] = [];
  rules.forEach((rule, index) => {
    let id = rule.id;
    if (!ITEM_ID_PATTERN.test(id) || usedRuleIds.has(id.toLowerCase())) {
      id = allocateUniqueId(rule.id, usedRuleIds, "rule");
      builder.warnings.push(
        `Normalized legacy rule id ${JSON.stringify(rule.id)} to ${JSON.stringify(id)}`,
      );
    } else {
      usedRuleIds.add(id.toLowerCase());
    }
    const normalizedRule: Rule = id === rule.id ? rule : { ...rule, id };
    const relPath = `rules/${id}.md`;
    const serialized = serializeRuleFile(normalizedRule, index);
    const bytes = Buffer.from(serialized, "utf8");
    if (editableText(bytes) === null) {
      builder.errors.push(`Rule ${rule.id} contains non-editable binary/NUL bytes`);
      return;
    }
    const roundTrip = parseRuleFile(id, serialized);
    if ("error" in roundTrip) {
      builder.errors.push(`Rule ${rule.id} failed round-trip parse: ${roundTrip.error}`);
    } else if (
      JSON.stringify(roundTrip.rule) !== JSON.stringify(normalizedRule) ||
      roundTrip.order !== index
    ) {
      builder.errors.push(`Rule ${rule.id} failed lossless round-trip equality`);
    }
    builder.addFile(relPath, bytes, false);
    plannedRules.push({
      legacyId: rule.id,
      id,
      relPath,
      name: normalizedRule.name,
      enabled: normalizedRule.enabled,
    });
  });
  return plannedRules;
}

function planMigratedSkills(
  skills: LegacyData["skills"],
  builder: PlanBuilder,
): MigrationPlan["skills"] {
  const plannedSkills: MigrationPlan["skills"] = [];
  for (const skill of skills) {
    const includedPaths: string[] = [];
    const includedForHash: { path: string; executable: boolean; sha256: string }[] = [];
    for (const file of skill.files) {
      const segments = file.path.split("/");
      if (file.path === ".disabled" || segments.some(isIgnoredEntryName)) {
        builder.warnings.push(
          `Skipped legacy skill file skills/${skill.name}/${file.path} (ignored or reserved filename)`,
        );
        continue;
      }
      const actualSha = sha256Bytes(file.bytes);
      if (actualSha !== file.sha256) {
        builder.errors.push(`Skill ${skill.name}/${file.path} stored sha256 disagrees with bytes`);
      }
      if (builder.addFile(`skills/${skill.name}/${file.path}`, file.bytes, file.executable)) {
        includedPaths.push(file.path);
        includedForHash.push({
          path: file.path,
          executable: file.executable,
          sha256: actualSha,
        });
      }
    }
    if (!skill.enabled) {
      builder.addFile(`skills/${skill.name}/.disabled`, new Uint8Array(), false);
    }
    plannedSkills.push({
      name: skill.name,
      enabled: skill.enabled,
      fileCount: includedPaths.length,
      treeSha: skill.treeSha,
      expectedTreeSha:
        includedPaths.length === skill.files.length ? skill.treeSha : treeSha(includedForHash),
      includedPaths,
    });
  }
  return plannedSkills;
}

/**
 * Plans the lossless export of legacy docs, skills, and rules into plain files.
 * Verifies in-memory round-trip parsing of every doc and rule before anything touches disk.
 */
export function planMigration(data: LegacyData): MigrationPlan {
  const errors: string[] = [];
  const warnings: string[] = [];
  const files: PlannedFile[] = [];
  const usedPaths = new Set<string>();

  const addFile = (relPath: string, bytes: Uint8Array, executable: boolean): boolean => {
    if (!isSafeSyncPath(relPath)) {
      errors.push(`Refused unsafe target path: ${relPath}`);
      return false;
    }
    if (bytes.length > MAX_SYNC_FILE_BYTES) {
      errors.push(`${relPath} exceeds the ${MAX_SYNC_FILE_BYTES}-byte sync limit`);
      return false;
    }
    const lower = relPath.toLowerCase();
    if (usedPaths.has(lower)) {
      errors.push(`Target path collision: ${relPath}`);
      return false;
    }
    usedPaths.add(lower);
    files.push({ relPath, executable, bytes, sha256: sha256Bytes(bytes) });
    return true;
  };

  const builder: PlanBuilder = { errors, warnings, addFile };
  const plannedDocs = planMigratedDocs(data.docs, builder);
  const plannedRules = planMigratedRules(data.rules, builder);
  const plannedSkills = planMigratedSkills(data.skills, builder);

  if (files.length > MAX_SYNC_FILES) {
    errors.push(
      `Migration plan has ${files.length} files, exceeding MAX_SYNC_FILES (${MAX_SYNC_FILES})`,
    );
  }
  const totalBytes = files.reduce((sum, f) => sum + f.bytes.length, 0);
  if (totalBytes > MAX_SYNC_TOTAL_BYTES) {
    errors.push(
      `Migration plan is ${totalBytes} bytes, exceeding MAX_SYNC_TOTAL_BYTES (${MAX_SYNC_TOTAL_BYTES})`,
    );
  }

  const agentsText = globalText(data.docs);
  return {
    docs: plannedDocs,
    rules: plannedRules,
    skills: plannedSkills,
    skippedDeleted: data.deleted,
    files,
    expectedAgentsMdSha256: agentsText === null ? null : sha256Bytes(agentsText),
    warnings,
    errors,
  };
}

async function verifyMigratedDocs(
  data: LegacyData,
  plan: MigrationPlan,
  readEntry: EntryReader,
  mismatches: string[],
): Promise<boolean> {
  const parsedDocs: { body: string; enabled: boolean; order: number | undefined; id: string }[] =
    [];
  for (let i = 0; i < data.docs.length; i++) {
    const legacy = data.docs[i]!;
    const planned = plan.docs[i];
    if (!planned) {
      mismatches.push(`Missing planned doc for ${legacy.id}`);
      continue;
    }
    if (!ITEM_ID_PATTERN.test(planned.id)) {
      mismatches.push(`Doc ${legacy.id} exported id ${planned.id} fails ITEM_ID_PATTERN`);
      continue;
    }
    const entry = await readEntry(planned.relPath);
    if (!entry) {
      mismatches.push(`Missing exported doc file ${planned.relPath}`);
      continue;
    }
    const text = editableText(entry.bytes);
    if (text === null) {
      mismatches.push(`Exported doc ${planned.relPath} is not valid editable UTF-8 text`);
      continue;
    }
    const parsed = parseDocFile(planned.id, text);
    parsedDocs.push({
      id: parsed.id,
      body: parsed.body,
      enabled: parsed.enabled,
      order: parsed.order,
    });
    if (parsed.name !== planned.name) {
      mismatches.push(`Doc ${legacy.id} name mismatch: ${parsed.name} !== ${planned.name}`);
    }
    if (parsed.enabled !== legacy.enabled) mismatches.push(`Doc ${legacy.id} enabled mismatch`);
    if (parsed.order !== i) {
      mismatches.push(`Doc ${legacy.id} order mismatch: ${parsed.order} !== ${i}`);
    }
    if (parsed.body !== legacy.body) {
      mismatches.push(`Doc ${legacy.id} body mismatch (bytes differ)`);
    }
  }
  parsedDocs.sort(compareOrdered);
  const actualAgents = globalText(parsedDocs);
  const actualAgentsSha = actualAgents === null ? null : sha256Bytes(actualAgents);
  const agentsMdMatched = actualAgentsSha === plan.expectedAgentsMdSha256;
  if (!agentsMdMatched) {
    mismatches.push(
      `Published AGENTS.md sha256 mismatch: ${actualAgentsSha} !== ${plan.expectedAgentsMdSha256}`,
    );
  }
  return agentsMdMatched;
}

async function verifyMigratedRules(
  data: LegacyData,
  plan: MigrationPlan,
  readEntry: EntryReader,
  mismatches: string[],
): Promise<void> {
  const parsedRules: { id: string; order: number | undefined; rule: Rule }[] = [];
  for (let i = 0; i < data.rules.length; i++) {
    const legacy = data.rules[i]!;
    const planned = plan.rules[i];
    if (!planned) {
      mismatches.push(`Missing planned rule for ${legacy.id}`);
      continue;
    }
    const entry = await readEntry(planned.relPath);
    if (!entry) {
      mismatches.push(`Missing exported rule file ${planned.relPath}`);
      continue;
    }
    const text = editableText(entry.bytes);
    if (text === null) {
      mismatches.push(`Exported rule ${planned.relPath} is not valid editable UTF-8 text`);
      continue;
    }
    const parsed = parseRuleFile(planned.id, text);
    if ("error" in parsed) {
      mismatches.push(`Rule ${planned.id} parse error: ${parsed.error}`);
      continue;
    }
    parsedRules.push({ id: planned.id, order: parsed.order, rule: parsed.rule });
  }
  parsedRules.sort(compareOrdered);
  if (parsedRules.length !== data.rules.length) {
    mismatches.push(`Rule count mismatch: ${parsedRules.length} !== ${data.rules.length}`);
    return;
  }
  for (let i = 0; i < data.rules.length; i++) {
    const planned = plan.rules[i]!;
    const expectedRule: Rule =
      planned.id === data.rules[i]!.id ? data.rules[i]! : { ...data.rules[i]!, id: planned.id };
    if (JSON.stringify(parsedRules[i]!.rule) !== JSON.stringify(expectedRule)) {
      mismatches.push(`Rule ${expectedRule.id} at index ${i} differs after export`);
    }
  }
}

async function verifySingleMigratedSkill(
  skill: LegacyData["skills"][number],
  plannedSkill: MigrationPlan["skills"][number] | undefined,
  readEntry: EntryReader,
  mismatches: string[],
): Promise<number> {
  let filesChecked = 0;
  const includedSet = new Set(plannedSkill?.includedPaths ?? skill.files.map((f) => f.path));
  const hashed: { path: string; executable: boolean; sha256: string }[] = [];
  for (const file of skill.files) {
    if (!includedSet.has(file.path)) continue;
    const relPath = `skills/${skill.name}/${file.path}`;
    const entry = await readEntry(relPath);
    if (!entry) {
      mismatches.push(`Missing exported skill file ${relPath}`);
      continue;
    }
    if (entry.sha256 !== file.sha256 || !Buffer.from(entry.bytes).equals(Buffer.from(file.bytes))) {
      mismatches.push(`Skill file ${relPath} bytes mismatch`);
    }
    if (entry.executable !== file.executable) {
      mismatches.push(`Skill file ${relPath} executable bit mismatch`);
    }
    hashed.push({ path: file.path, executable: entry.executable, sha256: entry.sha256 });
    filesChecked++;
  }
  const actualTreeSha = treeSha(hashed);
  const expectedTreeSha = plannedSkill?.expectedTreeSha ?? skill.treeSha;
  if (actualTreeSha !== expectedTreeSha) {
    mismatches.push(
      `Skill ${skill.name} treeSha mismatch: ${actualTreeSha} !== ${expectedTreeSha}`,
    );
  }
  const disabledEntry = await readEntry(`skills/${skill.name}/.disabled`);
  if (skill.enabled && disabledEntry !== null) {
    mismatches.push(`Enabled skill ${skill.name} unexpectedly has .disabled`);
  }
  if (!skill.enabled && disabledEntry === null) {
    mismatches.push(`Disabled skill ${skill.name} missing .disabled marker`);
  }
  return filesChecked;
}

async function verifyMigratedSkills(
  data: LegacyData,
  plan: MigrationPlan,
  readEntry: EntryReader,
  mismatches: string[],
): Promise<number> {
  let skillFilesChecked = 0;
  for (let sIdx = 0; sIdx < data.skills.length; sIdx++) {
    skillFilesChecked += await verifySingleMigratedSkill(
      data.skills[sIdx]!,
      plan.skills[sIdx],
      readEntry,
      mismatches,
    );
  }
  return skillFilesChecked;
}

async function verifyMigratedDiskTree(
  targetDir: string,
  plan: MigrationPlan,
  plannedByPath: ReadonlyMap<string, PlannedFile>,
  mismatches: string[],
): Promise<void> {
  const walked = await walkSyncTree(targetDir);
  if (walked.truncated) mismatches.push("Exported tree hit sync truncation cap");
  const actualPaths = Object.keys(walked.manifest).sort();
  const expectedPaths = plan.files.map((f) => f.relPath).sort();
  for (const p of actualPaths) {
    if (!plannedByPath.has(p)) mismatches.push(`Unexpected extra file on disk: ${p}`);
  }
  if (actualPaths.length !== expectedPaths.length) {
    mismatches.push(
      `Total file count mismatch: ${actualPaths.length} on disk !== ${expectedPaths.length} planned`,
    );
  }
}

/** Verifies an in-memory plan (for dry-run) or the files written on disk (for apply). */
export async function verifyMigration(
  data: LegacyData,
  plan: MigrationPlan,
  targetDir: string | null,
): Promise<MigrationVerification> {
  const mismatches: string[] = [];
  const plannedByPath = new Map(plan.files.map((f) => [f.relPath, f]));

  const readEntry: EntryReader = async (relPath) => {
    if (targetDir === null) {
      const planned = plannedByPath.get(relPath);
      return planned
        ? { bytes: planned.bytes, executable: planned.executable, sha256: planned.sha256 }
        : null;
    }
    const onDisk = await readSyncFile(targetDir, relPath);
    return onDisk
      ? { bytes: onDisk.bytes, executable: onDisk.executable, sha256: onDisk.sha256 }
      : null;
  };

  const agentsMdMatched = await verifyMigratedDocs(data, plan, readEntry, mismatches);
  await verifyMigratedRules(data, plan, readEntry, mismatches);
  const skillFilesChecked = await verifyMigratedSkills(data, plan, readEntry, mismatches);
  if (targetDir !== null) {
    await verifyMigratedDiskTree(targetDir, plan, plannedByPath, mismatches);
  }

  return {
    ok: mismatches.length === 0 && plan.errors.length === 0,
    docsChecked: data.docs.length,
    rulesChecked: data.rules.length,
    skillsChecked: data.skills.length,
    skillFilesChecked,
    agentsMdMatched,
    mismatches,
  };
}

/** True when `dir` already contains any synced files. */
export async function hasExistingSourceFiles(dir: string): Promise<boolean> {
  const walked = await walkSyncTree(dir);
  return Object.keys(walked.manifest).length > 0;
}

/** True when `markerPath` exists on disk. */
export async function hasMigrationMarker(markerPath: string): Promise<boolean> {
  return pathExists(markerPath);
}

/** File beside `source/` that journals a migration swap and names its backup folder. */
export const RESTORE_MARKER_FILE = "restore-pending.json";
/** Prefix of the folder a swap moves the replaced `source/` to. */
export const BACKUP_PREFIX = ".source-backup-";
/** Prefix of a `source/` a restore set aside instead of deleting. */
export const STRAY_PREFIX = ".source-stray-";
/** Prefix of a swap's staging folders, which hold nothing worth keeping. */
export const STAGE_PREFIX = ".source-migrating-";

/**
 * `restore`: the backup holds the authoritative catalog and boot moves it back to `source/`.
 * `drop`: the swap committed, `source/` is authoritative, and the backup only awaits removal.
 */
export type RestoreMarker = { backup: string; state: "restore" | "drop" };

/**
 * Reads the swap journal: null when absent, `"unreadable"` when it cannot be parsed or names no
 * backup. A BBP-136 marker (`{ backup }` only) reads as `restore`.
 */
export async function readRestoreMarker(
  path: string,
): Promise<RestoreMarker | "unreadable" | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
  try {
    const parsed = JSON.parse(text) as Partial<RestoreMarker>;
    const backup = parsed.backup;
    if (typeof backup !== "string" || !backup.startsWith(BACKUP_PREFIX) || backup.includes("/")) {
      return "unreadable";
    }
    return { backup, state: parsed.state === "drop" ? "drop" : "restore" };
  } catch {
    return "unreadable";
  }
}

/** Best-effort removal of the swap journal; a leftover one names a gone backup and is cleared later. */
export async function clearRestoreMarker(path: string): Promise<void> {
  await rm(path, { force: true }).catch(() => undefined);
}

const REMOVE_RETRY_DELAYS_MS = [0, 50, 250];

/** Removes `dir` recursively, retrying transient failures. False when it is still there. */
export async function removeWithRetry(dir: string): Promise<boolean> {
  for (const delay of REMOVE_RETRY_DELAYS_MS) {
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    try {
      await rm(dir, { recursive: true, force: true });
      return true;
    } catch {
      // Retry below.
    }
  }
  return !(await pathExists(dir));
}

/** Refuses symlinks on a directory path if it already exists. */
async function assertNotSymlink(path: string): Promise<boolean> {
  try {
    const st = await lstat(path);
    if (st.isSymbolicLink()) throw new SymlinkRefusedError(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

/**
 * Swaps `stageDir` into an existing `target`, journaled in the restore marker so a failure or
 * crash at any step leaves a state the caller's recovery and the next boot can finish. Returns
 * the backup's path when removing it kept failing.
 */
async function swapJournaled(args: {
  stageDir: string;
  target: string;
  suffix: string;
  tmpDir: string;
}): Promise<string | undefined> {
  const { stageDir, target, suffix, tmpDir } = args;
  const parentDir = dirname(target);
  const backupName = `${BACKUP_PREFIX}${suffix}`;
  const backupDir = join(parentDir, backupName);
  const restoreMarker = join(parentDir, RESTORE_MARKER_FILE);
  if (await pathExists(restoreMarker)) {
    throw new Error(
      `${restoreMarker} records an earlier swap that has not finished. Reload the plugin so boot finishes it, then retry. ` +
        `If the marker stays, inspect it and the backup it names, delete what you no longer need by hand, and retry.`,
    );
  }
  // Written before anything moves: if this fails, nothing has.
  await writeJsonAtomic(restoreMarker, tmpDir, { backup: backupName, state: "restore" });
  await rename(target, backupDir);
  try {
    await rename(stageDir, target);
  } catch (error) {
    // Put the previous folder back. If that fails too, the marker makes the caller's recovery
    // and the next boot restore the backup instead of publishing an empty catalog.
    const restored = await rename(backupDir, target).then(
      () => true,
      () => false,
    );
    if (restored) await clearRestoreMarker(restoreMarker);
    throw error;
  }
  // Commit point: from here the new folder is authoritative and the backup disposable.
  // Before `migration.json`, so a crash never pairs that marker with a restore of the old tree.
  await writeJsonAtomic(restoreMarker, tmpDir, { backup: backupName, state: "drop" });
  if (!(await removeWithRetry(backupDir))) return backupDir;
  await clearRestoreMarker(restoreMarker);
  return undefined;
}

/**
 * Runs a dry-run or live migration of `data` into `targetDir`.
 * Stages the entire export into a sibling directory on the target filesystem,
 * verifies every file on disk, and atomically swaps it into `targetDir` before
 * writing `migration.json`. Refuses symlinks and refuses to overwrite non-empty
 * `targetDir` unless `force` is true.
 */
export async function runMigration(args: {
  data: LegacyData;
  targetDir: string;
  tmpDir: string;
  markerPath?: string;
  apply: boolean;
  force?: boolean;
}): Promise<MigrationReport> {
  const { data, targetDir, tmpDir, markerPath, apply, force = false } = args;
  const plan = planMigration(data);
  const totalBytes = plan.files.reduce((sum, f) => sum + f.bytes.length, 0);
  const skillBytes = plan.files
    .filter((f) => f.relPath.startsWith("skills/"))
    .reduce((sum, f) => sum + f.bytes.length, 0);
  const summaryPlan: MigrationReport["plan"] = {
    docs: plan.docs,
    rules: plan.rules,
    skills: plan.skills,
    skippedDeleted: plan.skippedDeleted,
    expectedAgentsMdSha256: plan.expectedAgentsMdSha256,
    warnings: plan.warnings,
    errors: plan.errors,
    fileCount: plan.files.length,
    totalBytes,
    skillBytes,
  };

  if (!apply) {
    const verification = await verifyMigration(data, plan, null);
    return { dryRun: true, applied: false, targetDir, plan: summaryPlan, verification };
  }

  if (plan.errors.length > 0) {
    throw new Error(`Migration plan has errors; nothing written:\n${plan.errors.join("\n")}`);
  }

  const resolvedTarget = resolve(targetDir);
  const targetExists = await assertNotSymlink(resolvedTarget);
  if (markerPath) await assertNotSymlink(resolve(markerPath));

  if (!force && targetExists && (await hasExistingSourceFiles(resolvedTarget))) {
    throw new Error(
      `Target source folder ${targetDir} already contains files; pass --force to overwrite.`,
    );
  }

  // Stage completely in a sibling folder on the SAME filesystem so rename() is atomic and never hits EXDEV.
  const parentDir = dirname(resolvedTarget);
  await mkdir(parentDir, { recursive: true });
  const suffix = randomBytes(6).toString("hex");
  const stageDir = join(parentDir, `${STAGE_PREFIX}${suffix}`);
  const stageTmpDir = join(parentDir, `${STAGE_PREFIX}tmp-${suffix}`);

  let verification: MigrationVerification;
  let backupLeft: string | undefined;
  try {
    await ensureSourceFolders(stageDir);
    for (const file of plan.files) {
      await writeSyncFileAtomic(stageDir, stageTmpDir, file.relPath, file.bytes, file.executable);
    }

    verification = await verifyMigration(data, plan, stageDir);
    if (!verification.ok) {
      throw new Error(
        `Migration verification failed before swap:\n${verification.mismatches.join("\n")}`,
      );
    }

    // Atomically swap staged tree into `resolvedTarget`.
    if (targetExists) {
      backupLeft = await swapJournaled({ stageDir, target: resolvedTarget, suffix, tmpDir });
    } else {
      await rename(stageDir, resolvedTarget);
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(stageTmpDir, { recursive: true, force: true }).catch(() => undefined);
  }

  if (markerPath) {
    const marker = {
      version: 1,
      migratedAt: new Date().toISOString(),
      docs: plan.docs.length,
      rules: plan.rules.length,
      skills: plan.skills.length,
      files: plan.files.length,
      expectedAgentsMdSha256: plan.expectedAgentsMdSha256,
    };
    await writeJsonAtomic(markerPath, tmpDir, marker, { pretty: true });
  }

  return {
    dryRun: false,
    applied: true,
    targetDir,
    plan: summaryPlan,
    verification,
    ...(backupLeft === undefined ? {} : { backupLeft }),
  };
}

/** Human-readable migration diff & verification report. */
export function formatMigrationReport(report: MigrationReport): string {
  const { plan, verification } = report;
  const lines = [
    `Mode: ${report.dryRun ? "dry-run (no files written)" : "applied"}`,
    `Target: ${report.targetDir}`,
    `Global docs: ${plan.docs.length}`,
    ...plan.docs.map(
      (d) =>
        `  + ${d.relPath}  (from ${d.legacyId}, name=${JSON.stringify(d.name)}, ${d.enabled ? "on" : "off"})`,
    ),
    `Scoped rules: ${plan.rules.length}`,
    ...plan.rules.map(
      (r) => `  + ${r.relPath}  (name=${JSON.stringify(r.name)}, ${r.enabled ? "on" : "off"})`,
    ),
    `Skills: ${plan.skills.length} (${verification.skillFilesChecked} files, ${(plan.skillBytes / 1024).toFixed(1)} KiB skills / ${(plan.totalBytes / 1024).toFixed(1)} KiB total)`,
    ...plan.skills.map(
      (s) =>
        `  + skills/${s.name}/  (${s.fileCount} files, treeSha=${s.treeSha.slice(0, 12)}, ${s.enabled ? "on" : "off"})`,
    ),
    `Deleted tombstones skipped (not resurrected): ${plan.skippedDeleted.length}`,
    `AGENTS.md sha256: ${plan.expectedAgentsMdSha256 ?? "(none)"} (${verification.agentsMdMatched ? "MATCH" : "MISMATCH"})`,
    `Verification: ${verification.ok ? "PASS — 0 mismatches (100% lossless)" : `FAIL — ${verification.mismatches.length} mismatch(es)`}`,
    ...plan.warnings.map((w) => `  WARN: ${w}`),
    ...plan.errors.map((e) => `  ERROR: ${e}`),
    ...verification.mismatches.map((m) => `  MISMATCH: ${m}`),
  ];
  if (report.backupLeft !== undefined) {
    lines.push(
      `  WARN: could not remove the replaced folder's backup ${report.backupLeft}; the next boot retries.`,
    );
  }
  if (report.dryRun) lines.push("Dry run: pass --apply to export files.");
  return `${lines.join("\n")}\n`;
}

/** Opens a SQLite database file read-only, supporting both Bun and Node built-in `node:sqlite`. */
export async function openReadOnlySqlite(dbPath: string): Promise<{
  db: ReadOnlySqlite;
  close(): void;
}> {
  const st = await lstat(dbPath);
  if (st.isSymbolicLink()) throw new SymlinkRefusedError(dbPath);
  if ("Bun" in globalThis) {
    const bunSqlite = "bun:sqlite";
    const mod = (await import(bunSqlite)) as {
      Database: new (
        path: string,
        opts: { readonly: boolean },
      ) => {
        query(sql: string): { all(...p: unknown[]): unknown[]; get(...p: unknown[]): unknown };
        close(): void;
      };
    };
    const instance = new mod.Database(dbPath, { readonly: true });
    return {
      db: { prepare: (sql) => instance.query(sql) },
      close: () => instance.close(),
    };
  }
  const nodeSqlite = "node:sqlite";
  const mod = (await import(nodeSqlite)) as {
    DatabaseSync: new (
      path: string,
      opts: { readOnly: boolean },
    ) => ReadOnlySqlite & { close(): void };
  };
  const instance = new mod.DatabaseSync(dbPath, { readOnly: true });
  return { db: instance, close: () => instance.close() };
}

/** Helper to read legacy rules JSON from a file path for offline dry-runs/tests. */
export async function readLegacyRulesFile(path: string): Promise<Rule[]> {
  const raw = JSON.parse(await readFile(path, "utf8")) as unknown;
  return parseLegacyRules(raw);
}
