import { randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type { CatalogChange, ChangeResult } from "../../contract/catalog.ts";
import { checkSkillTree, pathError } from "../../core/edit-rules.ts";
import { MAX_DESCRIPTION_LENGTH, SKILL_NAME_PATTERN } from "../../core/skill-rules.ts";
import { treeSha } from "../../core/tree-sha.ts";
import { sha256Bytes } from "../../core/sync-paths.ts";
import {
  deleteSyncFileAndPrune,
  readSyncFile,
  writeSyncFileAtomic,
} from "../../files/sync-tree.ts";
import { serializeDocFile } from "../../core/source-format.ts";
import type { SourceFolder } from "./folder.ts";
import { readSkillFileBuffers, type LoadedDoc, type SkillFileBuffer } from "./loader.ts";
import type { TrashPayload } from "./trash.ts";

type Failure = Exclude<ChangeResult, { outcome: "saved" }>;
const invalid = (...errors: string[]): Failure => ({ outcome: "invalid", errors });
const conflict = (message: string): Failure => ({ outcome: "conflict", message });

/** What an edit works on. The caller holds the store's lock and has just read the folder. */
export type CatalogEdit = {
  folder: SourceFolder;
  /** Reads the folder back after a write. */
  commit: () => Promise<unknown>;
};

type Change<Op extends CatalogChange["op"]> = Extract<CatalogChange, { op: Op }>;

const enabledSkills = (folder: SourceFolder) =>
  new Set(folder.publishable().map((skill) => skill.name));

async function handleSaveFile(
  { folder, commit }: CatalogEdit,
  change: Change<"saveFile">,
): Promise<ChangeResult> {
  const skill = folder.skill(change.skill);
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
  const existingBuffers = await readSkillFileBuffers(folder.sourceDir, skill.name, skill.files);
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
    enabledSkills(folder),
  );
  if (check.errors.length > 0) return invalid(...check.errors);
  await writeSyncFileAtomic(
    folder.sourceDir,
    folder.tmpDir,
    `skills/${skill.name}/${change.path}`,
    bytes,
    executable,
  );
  await commit();
  const updatedSkill = folder.skill(skill.name);
  return {
    outcome: "saved",
    revision: folder.revision,
    sha256: nextFile.sha256,
    treeSha: updatedSkill?.treeSha ?? treeSha(nextFiles),
    warnings: check.warnings,
  };
}

async function handleDeleteFile(
  { folder, commit }: CatalogEdit,
  change: Change<"deleteFile">,
): Promise<ChangeResult> {
  if (change.path === "SKILL.md") return invalid("SKILL.md cannot be deleted; delete the skill");
  const skill = folder.skill(change.skill);
  if (!skill) return conflict(`${change.skill} no longer exists`);
  const current = skill.files.find((f) => f.path === change.path);
  if (!current) return conflict(`${change.path} was already deleted`);
  if (current.sha256 !== change.expectedSha256) {
    return conflict(`${change.path} changed since you opened it`);
  }
  const existingBuffers = await readSkillFileBuffers(
    folder.sourceDir,
    skill.name,
    skill.files.filter((f) => f !== current),
  );
  const check = checkSkillTree(skill.name, existingBuffers, new Set(), enabledSkills(folder));
  if (check.errors.length > 0) return invalid(...check.errors);
  await deleteSyncFileAndPrune(folder.sourceDir, `skills/${skill.name}/${change.path}`);
  await commit();
  const updatedSkill = folder.skill(skill.name);
  return {
    outcome: "saved",
    revision: folder.revision,
    treeSha: updatedSkill?.treeSha ?? treeSha(existingBuffers),
    warnings: check.warnings,
  };
}

async function handleCreateSkill(
  { folder, commit }: CatalogEdit,
  change: Change<"createSkill">,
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
  if (folder.skills().some((s) => s.name.toLowerCase() === name.toLowerCase())) {
    return invalid(`A skill named ${name} already exists`);
  }
  if (folder.deleted.some((d) => d.kind === "skill" && d.key === name)) {
    return invalid(`${name} is in Recently deleted; restore it there, or remove it first`);
  }
  const text = `---\n${stringifyYaml({ name, description }, { lineWidth: 0 })}---\n\n# ${name}\n`;
  const bytes = Buffer.from(text, "utf8");
  const sha = sha256Bytes(bytes);
  const files = [{ path: "SKILL.md", executable: false, sha256: sha, bytes }];
  const check = checkSkillTree(name, files, new Set(["SKILL.md"]), enabledSkills(folder));
  if (check.errors.length > 0) return invalid(...check.errors);
  await writeSyncFileAtomic(
    folder.sourceDir,
    folder.tmpDir,
    `skills/${name}/SKILL.md`,
    bytes,
    false,
  );
  await commit();
  const created = folder.skill(name);
  return {
    outcome: "saved",
    revision: folder.revision,
    sha256: sha,
    treeSha: created?.treeSha ?? treeSha(files),
    warnings: check.warnings,
  };
}

async function handleDeleteSkill(
  { folder, commit }: CatalogEdit,
  change: Change<"deleteSkill">,
): Promise<ChangeResult> {
  const skill = folder.skill(change.name);
  if (!skill) return conflict(`${change.name} was already deleted`);
  if (skill.treeSha !== change.expectedTreeSha) {
    return conflict(`${change.name} changed since you opened it; review it before deleting`);
  }
  const warnings = await folder.incomingLinks(skill.name);
  const buffers = await readSkillFileBuffers(folder.sourceDir, skill.name, skill.files);
  await folder.trash.write({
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
    await deleteSyncFileAndPrune(folder.sourceDir, `skills/${skill.name}/${f.path}`);
  }
  await deleteSyncFileAndPrune(folder.sourceDir, `skills/${skill.name}/.disabled`);
  await rm(join(folder.sourceDir, "skills", skill.name), { recursive: true, force: true }).catch(
    () => undefined,
  );
  await commit();
  return { outcome: "saved", revision: folder.revision, warnings };
}

async function handleSetSkillEnabled(
  { folder, commit }: CatalogEdit,
  change: Change<"setSkillEnabled">,
): Promise<ChangeResult> {
  const skill = folder.skill(change.name);
  if (!skill) return conflict(`${change.name} no longer exists`);
  const warnings = change.enabled ? [] : await folder.incomingLinks(skill.name);
  const marker = `skills/${skill.name}/.disabled`;
  if (change.enabled) await deleteSyncFileAndPrune(folder.sourceDir, marker);
  else await writeSyncFileAtomic(folder.sourceDir, folder.tmpDir, marker, new Uint8Array(), false);
  await commit();
  return { outcome: "saved", revision: folder.revision, warnings };
}

async function handleCreateDoc(
  { folder, commit }: CatalogEdit,
  change: Change<"createDoc">,
): Promise<ChangeResult> {
  const id = `doc_${randomBytes(6).toString("hex")}`;
  const nextOrder = folder.docs().reduce((max, d) => Math.max(max, d.order ?? -1), -1) + 1;
  const serialized = serializeDocFile({
    id,
    name: change.name,
    enabled: true,
    order: nextOrder,
    body: "",
    hasFrontmatter: true,
  });
  const bytes = Buffer.from(serialized, "utf8");
  await writeSyncFileAtomic(folder.sourceDir, folder.tmpDir, `instructions/${id}.md`, bytes, false);
  await commit();
  return {
    outcome: "saved",
    revision: folder.revision,
    id,
    sha256: sha256Bytes(bytes),
    warnings: [],
  };
}

async function updateDoc(
  { folder, commit }: CatalogEdit,
  id: string,
  expectedSha256: string | undefined,
  edit: Partial<Pick<LoadedDoc, "name" | "body" | "enabled" | "hasFrontmatter">>,
): Promise<ChangeResult> {
  const doc = folder.docs().find((d) => d.id === id);
  if (!doc) return conflict("This document no longer exists");
  if (expectedSha256 !== undefined && doc.sha256 !== expectedSha256) {
    return conflict(`${doc.name} changed since you opened it`);
  }
  const serialized = serializeDocFile({ ...doc, ...edit });
  const bytes = Buffer.from(serialized, "utf8");
  await writeSyncFileAtomic(
    folder.sourceDir,
    folder.tmpDir,
    `instructions/${doc.id}.md`,
    bytes,
    false,
  );
  await commit();
  return {
    outcome: "saved",
    revision: folder.revision,
    sha256: sha256Bytes(bytes),
    warnings: [],
  };
}

async function handleDeleteDoc(
  { folder, commit }: CatalogEdit,
  change: Change<"deleteDoc">,
): Promise<ChangeResult> {
  const doc = folder.docs().find((d) => d.id === change.id);
  if (!doc) return conflict("This document no longer exists");
  if (doc.sha256 !== change.expectedSha256) {
    return conflict(`${doc.name} changed since you opened it`);
  }
  const relPath = `instructions/${doc.id}.md`;
  const raw = await readSyncFile(folder.sourceDir, relPath);
  if (!raw) return conflict("This document no longer exists");
  await folder.trash.write({
    kind: "doc",
    key: doc.id,
    name: doc.name,
    at: Date.now(),
    rawBase64: raw.bytes.toString("base64"),
  });
  await deleteSyncFileAndPrune(folder.sourceDir, relPath);
  await commit();
  return { outcome: "saved", revision: folder.revision, warnings: [] };
}

async function restoreTrashPayload(folder: SourceFolder, entry: TrashPayload): Promise<void> {
  if (entry.kind !== "skill") {
    const bytes = Buffer.from(entry.rawBase64, "base64");
    await writeSyncFileAtomic(
      folder.sourceDir,
      folder.tmpDir,
      `${entry.kind === "doc" ? "instructions" : "rules"}/${entry.key}.md`,
      bytes,
      false,
    );
    return;
  }
  for (const f of entry.files) {
    const bytes = Buffer.from(f.base64, "base64");
    await writeSyncFileAtomic(
      folder.sourceDir,
      folder.tmpDir,
      `skills/${entry.key}/${f.path}`,
      bytes,
      f.executable,
    );
  }
  if (!entry.enabled) {
    await writeSyncFileAtomic(
      folder.sourceDir,
      folder.tmpDir,
      `skills/${entry.key}/.disabled`,
      new Uint8Array(),
      false,
    );
  }
}

async function handleRestore(
  { folder, commit }: CatalogEdit,
  change: Change<"restore">,
): Promise<ChangeResult> {
  const meta = folder.deleted.find((d) => d.kind === change.kind && d.key === change.key);
  if (!meta) return conflict("It is no longer in Recently deleted");
  const lowerKey = change.key.toLowerCase();
  const taken =
    change.kind === "skill"
      ? folder.skills().some((s) => s.name.toLowerCase() === lowerKey)
      : change.kind === "doc"
        ? folder.docs().some((d) => d.id.toLowerCase() === lowerKey)
        : folder.rules().some((r) => r.id.toLowerCase() === lowerKey);
  if (taken) {
    return invalid(`Something named ${change.key} exists now; rename or delete it first`);
  }
  const entry = await folder.trash.readPayload(meta);
  if (!entry) return conflict("It is no longer in Recently deleted");
  await restoreTrashPayload(folder, entry);
  await folder.trash.remove(change.kind, change.key);
  await commit();
  const restoredSkill = change.kind === "skill" ? folder.skill(change.key) : undefined;
  return {
    outcome: "saved",
    revision: folder.revision,
    ...(restoredSkill ? { treeSha: restoredSkill.treeSha } : {}),
    warnings: [],
  };
}

async function handleForget(
  { folder, commit }: CatalogEdit,
  change: Change<"forget">,
): Promise<ChangeResult> {
  const meta = folder.deleted.find((d) => d.kind === change.kind && d.key === change.key);
  if (!meta) return conflict("It is no longer in Recently deleted");
  await folder.trash.remove(change.kind, change.key);
  await commit();
  return { outcome: "saved", revision: folder.revision, warnings: [] };
}

export async function applyCatalogChange(
  edit: CatalogEdit,
  change: CatalogChange,
): Promise<ChangeResult> {
  switch (change.op) {
    case "saveFile":
      return handleSaveFile(edit, change);
    case "deleteFile":
      return handleDeleteFile(edit, change);
    case "createSkill":
      return handleCreateSkill(edit, change);
    case "deleteSkill":
      return handleDeleteSkill(edit, change);
    case "setSkillEnabled":
      return handleSetSkillEnabled(edit, change);
    case "createDoc":
      return handleCreateDoc(edit, change);
    case "saveDoc":
      return updateDoc(edit, change.id, change.expectedSha256, { body: change.body });
    case "renameDoc":
      return updateDoc(edit, change.id, undefined, { name: change.name, hasFrontmatter: true });
    case "setDocEnabled":
      return updateDoc(edit, change.id, undefined, {
        enabled: change.enabled,
        hasFrontmatter: true,
      });
    case "deleteDoc":
      return handleDeleteDoc(edit, change);
    case "restore":
      return handleRestore(edit, change);
    case "forget":
      return handleForget(edit, change);
  }
}
