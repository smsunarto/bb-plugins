import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type { CatalogChange, ChangeResult } from "../../contract/catalog.ts";
import { checkSkillTree, pathError } from "../../core/edit-rules.ts";
import { MAX_DESCRIPTION_LENGTH, SKILL_NAME_PATTERN } from "../../core/skill-rules.ts";
import { treeSha } from "../../core/tree-sha.ts";
import type { Rule } from "../../core/rules.ts";
import { sha256Bytes } from "../../core/sync-paths.ts";
import {
  deleteSyncFileAndPrune,
  readSyncFile,
  writeSyncFileAtomic,
} from "../../files/sync-tree.ts";
import { serializeDocFile } from "../../core/source-format.ts";
import type {
  TrashKind,
  LoadedDoc,
  LoadedSkill,
  LoadedSkillFile,
  SkillFileBuffer,
  TrashMeta,
  TrashPayload,
} from "./loader.ts";

type Failure = Exclude<ChangeResult, { outcome: "saved" }>;
const invalid = (...errors: string[]): Failure => ({ outcome: "invalid", errors });
const conflict = (message: string): Failure => ({ outcome: "conflict", message });

export type CatalogOpContext = {
  readonly sourceDir: string;
  readonly tmpDir: string;
  getRevision(): number;
  getDocs(): readonly LoadedDoc[];
  getRules(): readonly Rule[];
  getSkills(): readonly LoadedSkill[];
  getDeleted(): readonly TrashMeta[];
  enabledSkillNames(): Set<string>;
  incomingLinks(target: string): Promise<string[]>;
  readSkillFileBuffers(
    skillName: string,
    files: readonly LoadedSkillFile[],
    signal?: AbortSignal,
  ): Promise<SkillFileBuffer[]>;
  readTrashPayload(entry: TrashMeta): Promise<TrashPayload | null>;
  writeTrash(payload: TrashPayload): Promise<void>;
  removeTrash(kind: TrashKind, key: string): Promise<void>;
  commitLocal(force?: { catalog?: boolean; rules?: boolean }): Promise<void>;
};

type CatalogOpHandler<K extends CatalogChange["op"]> = (
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: K }>,
) => Promise<ChangeResult>;

type CatalogOpTable = {
  [K in CatalogChange["op"]]: CatalogOpHandler<K>;
};

async function handleSaveFile(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "saveFile" }>,
): Promise<ChangeResult> {
  const skill = ctx.getSkills().find((s) => s.name === change.skill);
  if (!skill) return conflict(`${change.skill} no longer exists`);
  const err = pathError(change.path, skill.name);
  if (err) return invalid(err);
  const current = skill.files.find((f) => f.path === change.path);
  if ((current?.sha256 ?? null) !== change.expectedSha256) {
    return conflict(
      current ? `${change.path} changed since you opened it` : `${change.path} was deleted`,
    );
  }
  if (current && !current.text) {
    return invalid(`${change.path} is not a text file, so it cannot be edited here`);
  }
  const bytes = Buffer.from(change.content, "utf8");
  const executable = (current?.executable ?? false) || change.content.startsWith("#!");
  const existingBuffers = await ctx.readSkillFileBuffers(skill.name, skill.files);
  const nextFile: SkillFileBuffer = {
    path: change.path,
    executable,
    sha256: sha256Bytes(bytes),
    bytes,
  };
  const nextFiles = current
    ? existingBuffers.map((f) => (f.path === change.path ? nextFile : f))
    : [...existingBuffers, nextFile];
  const check = checkSkillTree(
    skill.name,
    nextFiles,
    new Set([change.path]),
    ctx.enabledSkillNames(),
  );
  if (check.errors.length > 0) return invalid(...check.errors);
  await writeSyncFileAtomic(
    ctx.sourceDir,
    ctx.tmpDir,
    `skills/${skill.name}/${change.path}`,
    bytes,
    executable,
  );
  await ctx.commitLocal({ catalog: true });
  const updatedSkill = ctx.getSkills().find((s) => s.name === skill.name);
  return {
    outcome: "saved",
    revision: ctx.getRevision(),
    sha256: nextFile.sha256,
    treeSha: updatedSkill?.treeSha ?? treeSha(nextFiles),
    warnings: check.warnings,
  };
}

async function handleDeleteFile(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "deleteFile" }>,
): Promise<ChangeResult> {
  if (change.path === "SKILL.md") return invalid("SKILL.md cannot be deleted; delete the skill");
  const skill = ctx.getSkills().find((s) => s.name === change.skill);
  if (!skill) return conflict(`${change.skill} no longer exists`);
  const current = skill.files.find((f) => f.path === change.path);
  if (!current) return conflict(`${change.path} was already deleted`);
  if (current.sha256 !== change.expectedSha256) {
    return conflict(`${change.path} changed since you opened it`);
  }
  const existingBuffers = await ctx.readSkillFileBuffers(
    skill.name,
    skill.files.filter((f) => f !== current),
  );
  const check = checkSkillTree(skill.name, existingBuffers, new Set(), ctx.enabledSkillNames());
  if (check.errors.length > 0) return invalid(...check.errors);
  await deleteSyncFileAndPrune(ctx.sourceDir, `skills/${skill.name}/${change.path}`);
  await ctx.commitLocal({ catalog: true });
  const updatedSkill = ctx.getSkills().find((s) => s.name === skill.name);
  return {
    outcome: "saved",
    revision: ctx.getRevision(),
    treeSha: updatedSkill?.treeSha ?? treeSha(existingBuffers),
    warnings: check.warnings,
  };
}

async function handleCreateSkill(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "createSkill" }>,
): Promise<ChangeResult> {
  const name = change.name.trim();
  const description = change.description.trim();
  if (!SKILL_NAME_PATTERN.test(name)) {
    return invalid(
      `${JSON.stringify(name)} is not a valid skill name: lowercase letters, digits and single hyphens, up to 64`,
    );
  }
  if (description.length === 0 || description.length > MAX_DESCRIPTION_LENGTH) {
    return invalid(`The description must be 1-${MAX_DESCRIPTION_LENGTH} characters`);
  }
  if (ctx.getSkills().some((s) => s.name.toLowerCase() === name.toLowerCase())) {
    return invalid(`A skill named ${name} already exists`);
  }
  if (ctx.getDeleted().some((d) => d.kind === "skill" && d.key === name)) {
    return invalid(`${name} is in Recently deleted; restore it there, or remove it first`);
  }
  const text = `---\n${stringifyYaml({ name, description }, { lineWidth: 0 })}---\n\n# ${name}\n`;
  const bytes = Buffer.from(text, "utf8");
  const sha = sha256Bytes(bytes);
  const files = [{ path: "SKILL.md", executable: false, sha256: sha, bytes }];
  const check = checkSkillTree(name, files, new Set(["SKILL.md"]), ctx.enabledSkillNames());
  if (check.errors.length > 0) return invalid(...check.errors);
  await writeSyncFileAtomic(ctx.sourceDir, ctx.tmpDir, `skills/${name}/SKILL.md`, bytes, false);
  await ctx.commitLocal({ catalog: true });
  const created = ctx.getSkills().find((s) => s.name === name);
  return {
    outcome: "saved",
    revision: ctx.getRevision(),
    sha256: sha,
    treeSha: created?.treeSha ?? treeSha(files),
    warnings: check.warnings,
  };
}

async function handleDeleteSkill(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "deleteSkill" }>,
): Promise<ChangeResult> {
  const skill = ctx.getSkills().find((s) => s.name === change.name);
  if (!skill) return conflict(`${change.name} was already deleted`);
  if (skill.treeSha !== change.expectedTreeSha) {
    return conflict(`${change.name} changed since you opened it; review it before deleting`);
  }
  const warnings = await ctx.incomingLinks(skill.name);
  const buffers = await ctx.readSkillFileBuffers(skill.name, skill.files);
  await ctx.writeTrash({
    kind: "skill",
    key: skill.name,
    name: skill.name,
    at: Date.now(),
    enabled: skill.enabled,
    files: buffers.map((f) => ({
      path: f.path,
      executable: f.executable,
      base64: f.bytes.toString("base64"),
    })),
  });
  for (const f of skill.files) {
    await deleteSyncFileAndPrune(ctx.sourceDir, `skills/${skill.name}/${f.path}`);
  }
  await deleteSyncFileAndPrune(ctx.sourceDir, `skills/${skill.name}/.disabled`);
  await rm(join(ctx.sourceDir, "skills", skill.name), { recursive: true, force: true }).catch(
    () => undefined,
  );
  await ctx.commitLocal({ catalog: true });
  return { outcome: "saved", revision: ctx.getRevision(), warnings };
}

async function handleSetSkillEnabled(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "setSkillEnabled" }>,
): Promise<ChangeResult> {
  const skill = ctx.getSkills().find((s) => s.name === change.name);
  if (!skill) return conflict(`${change.name} no longer exists`);
  const warnings = change.enabled ? [] : await ctx.incomingLinks(skill.name);
  const marker = `skills/${skill.name}/.disabled`;
  if (change.enabled) await deleteSyncFileAndPrune(ctx.sourceDir, marker);
  else await writeSyncFileAtomic(ctx.sourceDir, ctx.tmpDir, marker, new Uint8Array(), false);
  await ctx.commitLocal({ catalog: true });
  return { outcome: "saved", revision: ctx.getRevision(), warnings };
}

async function handleCreateDoc(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "createDoc" }>,
): Promise<ChangeResult> {
  const id = `doc_${randomBytes(6).toString("hex")}`;
  const nextOrder = ctx.getDocs().reduce((max, d) => Math.max(max, d.order ?? -1), -1) + 1;
  const serialized = serializeDocFile({
    id,
    name: change.name,
    enabled: true,
    order: nextOrder,
    body: "",
    hasFrontmatter: true,
  });
  const bytes = Buffer.from(serialized, "utf8");
  await writeSyncFileAtomic(ctx.sourceDir, ctx.tmpDir, `instructions/${id}.md`, bytes, false);
  await ctx.commitLocal({ catalog: true });
  return {
    outcome: "saved",
    revision: ctx.getRevision(),
    id,
    sha256: sha256Bytes(bytes),
    warnings: [],
  };
}

async function updateDoc(
  ctx: CatalogOpContext,
  id: string,
  expectedSha256: string | undefined,
  transform: (doc: LoadedDoc) => LoadedDoc,
): Promise<ChangeResult> {
  const doc = ctx.getDocs().find((d) => d.id === id);
  if (!doc) return conflict("This document no longer exists");
  if (expectedSha256 !== undefined && doc.sha256 !== expectedSha256) {
    return conflict(`${doc.name} changed since you opened it`);
  }
  const serialized = serializeDocFile(transform(doc));
  const bytes = Buffer.from(serialized, "utf8");
  await writeSyncFileAtomic(ctx.sourceDir, ctx.tmpDir, `instructions/${doc.id}.md`, bytes, false);
  await ctx.commitLocal({ catalog: true });
  return {
    outcome: "saved",
    revision: ctx.getRevision(),
    sha256: sha256Bytes(bytes),
    warnings: [],
  };
}

function handleSaveDoc(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "saveDoc" }>,
): Promise<ChangeResult> {
  return updateDoc(ctx, change.id, change.expectedSha256, (doc) => ({
    ...doc,
    body: change.body,
  }));
}

function handleRenameDoc(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "renameDoc" }>,
): Promise<ChangeResult> {
  return updateDoc(ctx, change.id, undefined, (doc) => ({
    ...doc,
    name: change.name,
    hasFrontmatter: true,
  }));
}

function handleSetDocEnabled(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "setDocEnabled" }>,
): Promise<ChangeResult> {
  return updateDoc(ctx, change.id, undefined, (doc) => ({
    ...doc,
    enabled: change.enabled,
    hasFrontmatter: true,
  }));
}

async function handleDeleteDoc(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "deleteDoc" }>,
): Promise<ChangeResult> {
  const doc = ctx.getDocs().find((d) => d.id === change.id);
  if (!doc) return conflict("This document no longer exists");
  if (doc.sha256 !== change.expectedSha256) {
    return conflict(`${doc.name} changed since you opened it`);
  }
  const relPath = `instructions/${doc.id}.md`;
  const raw = await readSyncFile(ctx.sourceDir, relPath);
  if (!raw) return conflict("This document no longer exists");
  await ctx.writeTrash({
    kind: "doc",
    key: doc.id,
    name: doc.name,
    at: Date.now(),
    rawBase64: raw.bytes.toString("base64"),
  });
  await deleteSyncFileAndPrune(ctx.sourceDir, relPath);
  await ctx.commitLocal({ catalog: true });
  return { outcome: "saved", revision: ctx.getRevision(), warnings: [] };
}

async function restoreTrashPayload(ctx: CatalogOpContext, entry: TrashPayload): Promise<void> {
  if (entry.kind !== "skill") {
    const bytes = Buffer.from(entry.rawBase64, "base64");
    await writeSyncFileAtomic(
      ctx.sourceDir,
      ctx.tmpDir,
      `${entry.kind === "doc" ? "instructions" : "rules"}/${entry.key}.md`,
      bytes,
      false,
    );
    return;
  }
  for (const f of entry.files) {
    const bytes = Buffer.from(f.base64, "base64");
    await writeSyncFileAtomic(
      ctx.sourceDir,
      ctx.tmpDir,
      `skills/${entry.key}/${f.path}`,
      bytes,
      f.executable,
    );
  }
  if (!entry.enabled) {
    await writeSyncFileAtomic(
      ctx.sourceDir,
      ctx.tmpDir,
      `skills/${entry.key}/.disabled`,
      new Uint8Array(),
      false,
    );
  }
}

async function handleRestore(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "restore" }>,
): Promise<ChangeResult> {
  const meta = ctx.getDeleted().find((d) => d.kind === change.kind && d.key === change.key);
  if (!meta) return conflict("It is no longer in Recently deleted");
  const lowerKey = change.key.toLowerCase();
  const taken =
    change.kind === "skill"
      ? ctx.getSkills().some((s) => s.name.toLowerCase() === lowerKey)
      : change.kind === "doc"
        ? ctx.getDocs().some((d) => d.id.toLowerCase() === lowerKey)
        : ctx.getRules().some((r) => r.id.toLowerCase() === lowerKey);
  if (taken) {
    return invalid(`Something named ${change.key} exists now; rename or delete it first`);
  }
  const entry = await ctx.readTrashPayload(meta);
  if (!entry) return conflict("It is no longer in Recently deleted");
  await restoreTrashPayload(ctx, entry);
  await ctx.removeTrash(change.kind, change.key);
  await ctx.commitLocal({ catalog: true, rules: change.kind === "rule" });
  const restoredSkill =
    change.kind === "skill" ? ctx.getSkills().find((s) => s.name === change.key) : undefined;
  return {
    outcome: "saved",
    revision: ctx.getRevision(),
    ...(restoredSkill ? { treeSha: restoredSkill.treeSha } : {}),
    warnings: [],
  };
}

async function handleForget(
  ctx: CatalogOpContext,
  change: Extract<CatalogChange, { op: "forget" }>,
): Promise<ChangeResult> {
  const meta = ctx.getDeleted().find((d) => d.kind === change.kind && d.key === change.key);
  if (!meta) return conflict("It is no longer in Recently deleted");
  await ctx.removeTrash(change.kind, change.key);
  await ctx.commitLocal({ catalog: true });
  return { outcome: "saved", revision: ctx.getRevision(), warnings: [] };
}

const CATALOG_OP_HANDLERS: CatalogOpTable = {
  saveFile: handleSaveFile,
  deleteFile: handleDeleteFile,
  createSkill: handleCreateSkill,
  deleteSkill: handleDeleteSkill,
  setSkillEnabled: handleSetSkillEnabled,
  createDoc: handleCreateDoc,
  saveDoc: handleSaveDoc,
  renameDoc: handleRenameDoc,
  setDocEnabled: handleSetDocEnabled,
  deleteDoc: handleDeleteDoc,
  restore: handleRestore,
  forget: handleForget,
};

export function applyCatalogChange(
  ctx: CatalogOpContext,
  change: CatalogChange,
): Promise<ChangeResult> {
  const handler = CATALOG_OP_HANDLERS[change.op] as (
    ctx: CatalogOpContext,
    change: CatalogChange,
  ) => Promise<ChangeResult>;
  return handler(ctx, change);
}
