import { randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { SKILL_NAME_PATTERN } from "../catalog/skill-rules.ts";
import type { Rule } from "../shared/rules.ts";
import { sha256Bytes, throwIfAborted } from "../sync/paths.ts";

/**
 * Publishes the enabled global instructions, matching rules, and enabled skills
 * into one host's Devin config directory: `<devinDir>/AGENTS.md` links to a
 * read-only content-addressed copy of the composed text, and `<devinDir>/skills/<name>`
 * links to the skill folder in the host's mirror (or the server's source).
 *
 * Devin scans plain files and symlinks alike but has no content-addressed skill
 * tier, so skill links point straight at the synced skill folders. A link whose
 * target lives under this plugin's own folders is ours; anything else belongs
 * to the user and is never touched. Every run derives its work from what is on
 * disk, so a run after a crash at any point converges.
 */

export const DEVIN_PROVIDER_ID = "devin";

const TEMP_PREFIX = ".bb-agent-instructions-tmp-";

const errorCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
const isMissingOrNotDir = (error: unknown) => {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
};

/** Where this host's Devin reads its configuration, or null when Devin publishing is off. */
export function resolveDevinDir(options?: {
  devinDir?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}): string | null {
  if (options?.devinDir !== undefined) {
    return options.devinDir === null ? null : resolve(options.devinDir);
  }
  const env = options?.env ?? process.env;
  if (env.BB_DEVIN_CONFIG_DIR !== undefined) {
    const trimmed = env.BB_DEVIN_CONFIG_DIR.trim();
    if (trimmed === "" || trimmed === "0" || trimmed.toLowerCase() === "off") return null;
    return resolve(trimmed);
  }
  // Unit tests must never touch a developer's real ~/.config/devin unless they
  // explicitly pass devinDir or set BB_DEVIN_CONFIG_DIR.
  if (env.BB_TEST_TMP_ROOT) return null;
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? homedir();
  if (platform === "win32") {
    return join(env.APPDATA?.trim() || join(homeDir, "AppData", "Roaming"), "devin");
  }
  return join(env.XDG_CONFIG_HOME?.trim() || join(homeDir, ".config"), "devin");
}

function devinRuleMatches(rule: Rule, hostId: string | null): boolean {
  const { when } = rule;
  return (
    rule.enabled &&
    when.models.length === 0 &&
    when.projects.length === 0 &&
    (when.hosts.length === 0 || (hostId !== null && when.hosts.includes(hostId))) &&
    (when.providers.length === 0 || when.providers.includes(DEVIN_PROVIDER_ID))
  );
}

/**
 * The text Devin agents get: enabled docs in order, then enabled rules that
 * match this host and Devin globally, or null when there is nothing to publish.
 */
export function composeDevinAgentsMd(
  docs: readonly { body: string; enabled: boolean }[],
  rules: readonly Rule[],
  hostId: string | null,
): string | null {
  const chunks: string[] = [];
  for (const doc of docs) {
    const body = doc.body.trim();
    if (doc.enabled && body.length > 0) chunks.push(body);
  }
  for (const rule of rules) {
    if (!devinRuleMatches(rule, hostId)) continue;
    const text = rule.instructions.trim();
    if (text.length > 0) chunks.push(text);
  }
  return chunks.length > 0 ? `${chunks.join("\n\n")}\n` : null;
}

export type DevinPublishInput = {
  sourceSkillsDir: string;
  ownDir: string;
  devinDir: string | null;
  agentsMd: string | null;
  skills: readonly string[];
  signal?: AbortSignal;
};

export type DevinAgentsMdOutcome =
  | "linked"
  | "relinked"
  | "unlinked"
  | "unchanged"
  | "none"
  | "conflict";

export type DevinPublishReport =
  | { status: "skipped"; reason: "disabled" | "no-devin-dir"; devinDir: string | null }
  | {
      status: "synced";
      devinDir: string;
      agentsMd: DevinAgentsMdOutcome;
      linked: string[];
      relinked: string[];
      unlinked: string[];
      unchanged: number;
      skippedMissing: string[];
      conflicts: string[];
      removedTexts: number;
    };

type AgentsEntry =
  | { kind: "missing" }
  | { kind: "ours"; target: string }
  | { kind: "adopt" }
  | { kind: "foreign" };

type SkillEntry = { kind: "missing" } | { kind: "ours"; target: string } | { kind: "foreign" };

async function sweepTempFiles(dir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    if (isMissingOrNotDir(error)) return;
    throw error;
  }
  for (const name of entries) {
    if (name.startsWith(TEMP_PREFIX)) await rm(join(dir, name), { recursive: true, force: true });
  }
}

/** Replaces whatever link is at `linkPath` with one to `targetPath`, in one step. */
async function placeSymlink(linkPath: string, targetPath: string, stagingDir: string) {
  await mkdir(stagingDir, { recursive: true });
  await mkdir(dirname(linkPath), { recursive: true });
  const staged = join(stagingDir, `${TEMP_PREFIX}${randomBytes(6).toString("hex")}`);
  await symlink(targetPath, staged);
  try {
    await rename(staged, linkPath);
  } catch (error) {
    await unlink(staged).catch(() => undefined);
    if (errorCode(error) !== "EXDEV") throw error;
    const local = join(dirname(linkPath), `${TEMP_PREFIX}${randomBytes(6).toString("hex")}`);
    await symlink(targetPath, local);
    try {
      await rename(local, linkPath);
    } catch (renameError) {
      await unlink(local).catch(() => undefined);
      throw renameError;
    }
  }
}

/** Writes a read-only copy of `text` at `textPath` unless it is already there. */
async function ensureTextFile(textPath: string, text: string, stagingDir: string): Promise<void> {
  try {
    await lstat(textPath);
    return;
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  await mkdir(stagingDir, { recursive: true });
  await mkdir(dirname(textPath), { recursive: true });
  const staged = join(stagingDir, `${TEMP_PREFIX}${randomBytes(6).toString("hex")}`);
  await writeFile(staged, text, "utf8");
  await chmod(staged, 0o444);
  try {
    await rename(staged, textPath);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    await unlink(staged).catch(() => undefined);
  }
}

/** Whether `agentsMdPath` is absent, a link into `own`, an adoptable copy, or something else. */
async function inspectAgentsMd(
  agentsMdPath: string,
  resolvedOwn: string,
  agentsMd: string | null,
): Promise<AgentsEntry> {
  let st;
  try {
    st = await lstat(agentsMdPath);
  } catch (error) {
    if (isMissingOrNotDir(error)) return { kind: "missing" };
    throw error;
  }
  if (st.isSymbolicLink()) {
    const target = resolve(dirname(agentsMdPath), await readlink(agentsMdPath));
    return target.startsWith(resolvedOwn + sep) ? { kind: "ours", target } : { kind: "foreign" };
  }
  if (st.isFile() && agentsMd !== null) {
    const content = await readFile(agentsMdPath, "utf8");
    // A regular file with the exact target text is adopted: a seamless upgrade
    // from a previously synced regular file, with no conflict for the user.
    if (content === agentsMd) return { kind: "adopt" };
  }
  return { kind: "foreign" };
}

async function reconcileAgentsMd(args: {
  devinAgentsMd: string;
  resolvedOwn: string;
  textsDir: string;
  stagingDir: string;
  agentsMd: string | null;
}): Promise<{ outcome: DevinAgentsMdOutcome; textPath: string | null }> {
  const { devinAgentsMd, resolvedOwn, textsDir, stagingDir, agentsMd } = args;
  const entry = await inspectAgentsMd(devinAgentsMd, resolvedOwn, agentsMd);
  if (agentsMd !== null && entry.kind !== "foreign") {
    const textPath = join(textsDir, `${sha256Bytes(agentsMd)}.md`);
    await ensureTextFile(textPath, agentsMd, stagingDir);
    if (entry.kind === "ours" && entry.target === textPath) {
      return { outcome: "unchanged", textPath };
    }
    await placeSymlink(devinAgentsMd, textPath, stagingDir);
    return { outcome: entry.kind === "ours" ? "relinked" : "linked", textPath };
  }
  if (agentsMd === null) {
    if (entry.kind === "ours") {
      await unlink(devinAgentsMd);
      return { outcome: "unlinked", textPath: null };
    }
    return { outcome: "none", textPath: null };
  }
  return { outcome: "conflict", textPath: null };
}

/** Deletes texts in `textsDir` that nothing links to any more. */
async function collectTexts(
  textsDir: string,
  keep: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(textsDir);
  } catch (error) {
    if (isMissingOrNotDir(error)) return 0;
    throw error;
  }
  let removed = 0;
  for (const name of entries) {
    throwIfAborted(signal);
    const path = join(textsDir, name);
    if (keep.has(path)) continue;
    await chmod(path, 0o644).catch(() => undefined);
    try {
      await unlink(path);
      removed++;
    } catch (error) {
      if (errorCode(error) !== "ENOENT") throw error;
    }
  }
  return removed;
}

/** Whether `path` is absent, a link into `sourceSkills`, or something else. */
async function inspectSkill(path: string, sourceSkills: string): Promise<SkillEntry> {
  try {
    if (!(await lstat(path)).isSymbolicLink()) return { kind: "foreign" };
  } catch (error) {
    if (isMissingOrNotDir(error)) return { kind: "missing" };
    throw error;
  }
  const target = resolve(dirname(path), await readlink(path));
  return target.startsWith(sourceSkills + sep) ? { kind: "ours", target } : { kind: "foreign" };
}

/** Whether the skill is enabled on disk: a regular SKILL.md and no .disabled marker. */
async function skillIsPublishable(skillDir: string): Promise<boolean> {
  try {
    if (!(await lstat(join(skillDir, "SKILL.md"))).isFile()) return false;
  } catch (error) {
    if (isMissingOrNotDir(error)) return false;
    throw error;
  }
  try {
    await lstat(join(skillDir, ".disabled"));
    return false;
  } catch (error) {
    if (isMissingOrNotDir(error)) return true;
    throw error;
  }
}

async function wantedSkills(
  skills: readonly string[],
  resolvedSourceSkills: string,
  skippedMissing: string[],
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const wanted = new Map<string, string>();
  for (const name of skills) {
    throwIfAborted(signal);
    if (!SKILL_NAME_PATTERN.test(name)) {
      skippedMissing.push(name);
      continue;
    }
    const skillDir = join(resolvedSourceSkills, name);
    // A skill missing or disabled on disk must not become a broken symlink.
    if (!(await skillIsPublishable(skillDir))) {
      skippedMissing.push(name);
      continue;
    }
    wanted.set(name, skillDir);
  }
  return wanted;
}

async function skillEntries(
  devinSkillsDir: string,
  resolvedSourceSkills: string,
  wanted: ReadonlyMap<string, string>,
): Promise<Map<string, SkillEntry>> {
  const entries = new Map<string, SkillEntry>();
  let existing: string[] = [];
  try {
    existing = await readdir(devinSkillsDir);
  } catch (error) {
    if (!isMissingOrNotDir(error)) throw error;
  }
  for (const name of existing) {
    if (name.startsWith(TEMP_PREFIX)) continue;
    entries.set(name, await inspectSkill(join(devinSkillsDir, name), resolvedSourceSkills));
  }
  // A wanted name is inspected rather than assumed missing: on a
  // case-insensitive disk, `dev` can be the user's `Dev`.
  for (const name of wanted.keys()) {
    if (!entries.has(name)) {
      entries.set(name, await inspectSkill(join(devinSkillsDir, name), resolvedSourceSkills));
    }
  }
  return entries;
}

type SkillsOutcome = {
  linked: string[];
  relinked: string[];
  unlinked: string[];
  unchanged: number;
  conflicts: string[];
};

async function reconcileSkills(args: {
  devinSkillsDir: string;
  resolvedSourceSkills: string;
  stagingDir: string;
  skills: readonly string[];
  skippedMissing: string[];
  signal?: AbortSignal;
}): Promise<SkillsOutcome> {
  const { devinSkillsDir, resolvedSourceSkills, stagingDir, skills, skippedMissing, signal } = args;
  const outcome: SkillsOutcome = {
    linked: [],
    relinked: [],
    unlinked: [],
    unchanged: 0,
    conflicts: [],
  };
  const wanted = await wantedSkills(skills, resolvedSourceSkills, skippedMissing, signal);
  const entries = await skillEntries(devinSkillsDir, resolvedSourceSkills, wanted);
  for (const [name, entry] of entries) {
    throwIfAborted(signal);
    const path = join(devinSkillsDir, name);
    const target = wanted.get(name);
    if (entry.kind === "foreign") {
      // Foreign entries belong to the user (for example a real gitbutler/ folder).
      if (target !== undefined) outcome.conflicts.push(`skills/${name}`);
      continue;
    }
    if (target === undefined) {
      if (entry.kind === "ours") {
        await unlink(path);
        outcome.unlinked.push(name);
      }
      continue;
    }
    if (entry.kind === "ours" && entry.target === target) {
      outcome.unchanged++;
      continue;
    }
    await placeSymlink(path, target, stagingDir);
    (entry.kind === "ours" ? outcome.relinked : outcome.linked).push(name);
  }
  return outcome;
}

async function runDevinPublish(input: DevinPublishInput): Promise<DevinPublishReport> {
  throwIfAborted(input.signal);
  if (input.devinDir === null) return { status: "skipped", reason: "disabled", devinDir: null };
  const devinDir = resolve(input.devinDir);
  try {
    if (!(await stat(devinDir)).isDirectory()) {
      return { status: "skipped", reason: "no-devin-dir", devinDir };
    }
  } catch (error) {
    if (isMissingOrNotDir(error)) return { status: "skipped", reason: "no-devin-dir", devinDir };
    throw error;
  }

  const resolvedOwn = resolve(input.ownDir);
  const textsDir = join(resolvedOwn, "agents-md");
  const stagingDir = join(resolvedOwn, "tmp");
  const resolvedSourceSkills = resolve(input.sourceSkillsDir);
  const devinAgentsMd = join(devinDir, "AGENTS.md");
  const devinSkillsDir = join(devinDir, "skills");

  // Whatever an interrupted run left half made.
  await rm(stagingDir, { recursive: true, force: true });
  await sweepTempFiles(devinDir);
  await sweepTempFiles(devinSkillsDir);
  throwIfAborted(input.signal);

  const agents = await reconcileAgentsMd({
    devinAgentsMd,
    resolvedOwn,
    textsDir,
    stagingDir,
    agentsMd: input.agentsMd,
  });
  throwIfAborted(input.signal);

  const skippedMissing: string[] = [];
  const skills = await reconcileSkills({
    devinSkillsDir,
    resolvedSourceSkills,
    stagingDir,
    skills: input.skills,
    skippedMissing,
    signal: input.signal,
  });
  throwIfAborted(input.signal);

  // Keep what this run wants and whatever AGENTS.md links to now, which covers
  // a text another run linked meanwhile.
  const keep = new Set<string>();
  if (agents.textPath) keep.add(agents.textPath);
  const currentAgents = await inspectAgentsMd(devinAgentsMd, resolvedOwn, null);
  if (currentAgents.kind === "ours") keep.add(currentAgents.target);
  const removedTexts = await collectTexts(textsDir, keep, input.signal);

  await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);

  const conflicts = [...(agents.outcome === "conflict" ? ["AGENTS.md"] : []), ...skills.conflicts];
  return {
    status: "synced",
    devinDir,
    agentsMd: agents.outcome,
    linked: skills.linked,
    relinked: skills.relinked,
    unlinked: skills.unlinked,
    unchanged: skills.unchanged,
    skippedMissing,
    conflicts,
    removedTexts,
  };
}

// One publish chain per Devin config directory, so concurrent publishes on the
// same host never race their symlinks, text copies, or the shared staging folder.
const publishChains = new Map<string, Promise<unknown>>();

/** Makes one host's Devin config directory match the catalog, serialized per directory. */
export function publishDevin(input: DevinPublishInput): Promise<DevinPublishReport> {
  const key = input.devinDir === null ? "<disabled>" : resolve(input.devinDir);
  const tail = (publishChains.get(key) ?? Promise.resolve()).then(() => runDevinPublish(input));
  publishChains.set(
    key,
    tail.then(
      () => undefined,
      () => undefined,
    ),
  );
  const chain = publishChains.get(key)!;
  void chain.then(() => {
    if (publishChains.get(key) === chain) publishChains.delete(key);
    return undefined;
  });
  return tail;
}

/** Test seam: resolves once every publish queued so far on `devinDir` has settled. */
export async function devinPublishesSettled(devinDir: string): Promise<void> {
  await publishChains.get(resolve(devinDir));
}
