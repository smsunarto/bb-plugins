import { lstatSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { ensureStorageRoot, type CommandDeps } from "./commands/deps.ts";
import { DRIVE_FILES, resolveDrivePath } from "./drive.ts";
import { crewThreadTitle } from "./spawn.ts";
import { repoKey } from "./store/captains.ts";
import { hashImage, type Step, type Target } from "./store/cutover.ts";
import type { Manifest } from "./store/references.ts";
import type { sessions } from "./cutover-inventory.ts";

// Markdown and inline code are opaque, but a quote in the surrounding prose
// can span them. Protect prose only after finding the matching closer.
function markdownPieces(original: string) {
  const pieces: { text: string; protected: boolean }[] = [];
  const starts = new Map<string, number>();
  let fence = "";
  for (const line of original.split(/(?<=\n)/u)) {
    if (fence) {
      pieces.push({ text: line, protected: true });
      if (line.trim().startsWith(fence) && !line.trim().replaceAll(fence[0]!, "")) fence = "";
      continue;
    }
    fence = /^\s*(`{3,}|~{3,})/u.exec(line)?.[1] ?? "";
    if (fence || /^\s*>/u.test(line)) {
      pieces.push({ text: line, protected: true });
      continue;
    }
    line.split(/("(?:\\.|[^"\\\n])*"|(?<!\w)'[^'\n]*'|`[^`\n]*`|[“”‘’])/gu).forEach((text, i) => {
      if (!text) return;
      if (text === "“" || text === "‘") starts.set(text === "“" ? "”" : "’", pieces.length);
      const start = starts.get(text);
      if (start !== undefined) {
        for (let j = start; j < pieces.length; j++) pieces[j]!.protected = true;
        starts.delete(text);
      }
      pieces.push({ text, protected: i % 2 === 1 });
    });
  }
  return pieces;
}

function rewriter(m: Manifest, warnings: Set<string>) {
  const keys = new Map<string, string>();
  const urls = new Map<string, string>();
  const files = new Map<string, string>();
  const prefixes = new Map<string, Set<string>>();
  for (const t of m.tasks) {
    if (t.status !== "migrated") continue;
    for (const k of [t.legacyKey, ...t.aliases]) {
      keys.set(k, t.identifier);
      urls.set(k, t.url);
    }
    const set = prefixes.get(t.legacyProject) ?? new Set();
    set.add(t.identifier.split("-")[0]!);
    prefixes.set(t.legacyProject, set);
    for (const f of t.files) files.set(f.legacyFileId, f.attachmentId);
  }
  const ids = [...files.keys()]
    .sort((a, b) => b.length - a.length)
    .map((x) => x.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"));
  const token = new RegExp(
    String.raw`(?:https?://[^/\s]+)?/plugins/scott-tasks/tasks/task/[A-Z][A-Z0-9]*-\d+|https?://[^\s)"'<>]+|${ids.length ? `(?<![\\w-])(?:${ids.join("|")})(?![\\w-])|` : ""}[A-Z][A-Z0-9]*-\d+`,
    "gu",
  );
  const warn = (id: string, k: string) => {
    warnings.add(`${id}: ambiguous or excluded ${k}`);
    return k;
  };
  function text(id: string, original: string) {
    const replace = (line: string) =>
      line.replace(token, (k: string, i: number) => {
        const url = k.includes("/plugins/scott-tasks/tasks/task/");
        if (!url && /^https?:/u.test(k)) return k;
        if ((!url && /[\w-]/u.test(line[i - 1] ?? "")) || /[\w-]/u.test(line[i + k.length] ?? ""))
          return warn(id, k);
        const dest = url ? urls.get(k.split("/").pop()!) : keys.get(k);
        const file = files.get(k);
        return dest && file ? warn(id, k) : (dest ?? file ?? warn(id, k));
      });
    return id.endsWith(".json")
      ? replace(original)
      : markdownPieces(original)
          .map((piece) => (piece.protected ? piece.text : replace(piece.text)))
          .join("");
  }
  function path(id: string, destinations: Map<string, Set<string>>) {
    const repo = /^repos\/([A-Z0-9]+)\.md$/u.exec(id)?.[1];
    if (repo) {
      const set = destinations.get(repo);
      if (set?.size === 1) return `repos/${[...set][0]}.md`;
      if (set) return warn(id, repo);
    }
    const steps = /^crew\/(.+)-steps\.json$/iu.exec(id)?.[1];
    if (!steps) return id;
    const key = keys.get(steps.toUpperCase());
    if (!key) {
      warn(id, steps);
      return id;
    }
    return `crew/${steps === steps.toLowerCase() ? key.toLowerCase() : key}-steps.json`;
  }
  return { text, path, prefixes };
}

function drivePath(d: CommandDeps, t: Target) {
  const dir = d.registry.driveDir(t.captain);
  if (!dir) throw new Error(`Drive unavailable ${t.captain}`);
  const path = resolveDrivePath(dir, t.id);
  if (path !== join(dir, t.id) || lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error(`unsafe Drive path ${t.id}`);
  return path;
}

function file(d: CommandDeps, t: Target) {
  const path = drivePath(d, t);
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const bytes = readFileSync(path);
  const value = bytes.toString();
  if (!Buffer.from(value).equals(bytes)) throw new Error(`invalid UTF-8 ${path}`);
  return value;
}

function paths(root: string) {
  const result: string[] = [...DRIVE_FILES];
  for (const folder of ["repos", "crew", "briefs"]) {
    const dir = resolveDrivePath(root, folder);
    if (!lstatSync(dir, { throwIfNoEntry: false })) continue;
    for (const item of readdirSync(dir, { withFileTypes: true, recursive: folder === "briefs" })) {
      if (
        !item.isFile() ||
        (folder === "repos" && !item.name.endsWith(".md")) ||
        (folder === "crew" && !item.name.endsWith("-steps.json"))
      )
        continue;
      result.push(join(item.parentPath, item.name).slice(root.length + 1));
    }
  }
  return result.sort();
}

type AddStep = (t: Target, before: string | null, after: string | null) => void;
type Group = Awaited<ReturnType<typeof sessions>>[number];

function parseTitles(raw: string) {
  const titles = new Map<string, string>();
  for (const line of raw.trimEnd().split("\n"))
    if (line)
      for (const row of JSON.parse(line).tasks)
        if (typeof row.title === "string") titles.set(row.id, row.title);
  return titles;
}

function planCrew(
  group: Group,
  tasks: Map<string, Manifest["tasks"][number]>,
  titles: Map<string, string>,
  add: AddStep,
) {
  const captain = group.captain.threadId;
  for (const c of group.crew) {
    if (!c.meta) continue;
    const task = tasks.get(c.meta.taskId);
    const valid =
      task?.status === "migrated" && [task.legacyKey, ...task.aliases].includes(c.meta.taskKey);
    if (!valid) throw new Error(`ambiguous or excluded crew ${c.id}`);
    const old = JSON.stringify(c.original);
    add(
      { kind: "crew", captain, id: c.id },
      old,
      JSON.stringify({ ...JSON.parse(old), issueId: task.issueId, issueKey: task.identifier }),
    );
    const fallback = c.title?.replace(/^.*? · /u, "") ?? task.identifier;
    add(
      { kind: "title", captain, id: c.id },
      c.title,
      crewThreadTitle({ key: task.identifier, title: titles.get(task.legacyTaskId) ?? fallback }),
    );
  }
}

function planFiles(
  d: CommandDeps,
  group: Group,
  rewrite: ReturnType<typeof rewriter>,
  add: AddStep,
) {
  const captain = group.captain.threadId;
  const prefixes = new Map(rewrite.prefixes);
  for (const repo of group.captain.repos) {
    const old = repo.tasksProjectKey;
    const key = repoKey(repo);
    if (old && key && key !== old) prefixes.set(old, new Set([key]));
  }
  const root = d.registry.driveDir(captain);
  if (!root) throw new Error(`Drive unavailable ${captain}`);
  for (const id of paths(root)) {
    const t: Target = { kind: "file", captain, id };
    const before = file(d, t);
    if (before === null) continue;
    const dest = rewrite.path(id, prefixes);
    const after = rewrite.text(id, before);
    if (dest === id) add(t, before, after);
    else {
      const target = { ...t, id: dest };
      if (file(d, target) !== null) throw new Error(`destination already exists ${dest}`);
      add(target, null, after);
      add(t, before, null);
    }
  }
}

export async function planSteps(d: CommandDeps, m: Manifest, groups: Group[], raw: string) {
  const warnings = new Set<string>();
  const rewrite = rewriter(m, warnings);
  const tasks = new Map(m.tasks.map((t) => [t.legacyTaskId, t]));
  const titles = parseTitles(raw);
  const steps: Step[] = [];
  const add: AddStep = (t, before, after) => {
    if (before !== after) steps.push({ ...t, before, after });
  };
  await ensureStorageRoot(d);
  for (const group of groups) {
    planCrew(group, tasks, titles, add);
    planFiles(d, group, rewrite, add);
    const captain = group.captain.threadId;
    for (const r of d.store.cutover.routines(captain))
      add({ kind: "routine", captain, id: r.id }, r.instruction, rewrite.text(r.id, r.instruction));
  }
  return { steps, warnings: [...warnings] };
}

async function read(d: CommandDeps, t: Target) {
  const { threads } = d.bb.sdk;
  switch (t.kind) {
    case "file":
      return file(d, t);
    case "routine":
      return d.store.cutover.routine(t.id);
    case "crew":
      return JSON.stringify((await threads.getPluginMetadata({ threadId: t.id }))["crew"] ?? null);
    case "title":
      return (await threads.get({ threadId: t.id })).title;
  }
}

async function write(d: CommandDeps, t: Target, value: string | null) {
  const { threads } = d.bb.sdk;
  switch (t.kind) {
    case "file": {
      const path = drivePath(d, t);
      if (value === null) unlinkSync(path);
      else d.drive.write(path, value);
      break;
    }
    case "routine":
      d.store.cutover.updateRoutine(t.id, value!);
      break;
    case "crew":
      await threads.updatePluginMetadata({ threadId: t.id, set: { crew: JSON.parse(value!) } });
      break;
    case "title":
      await threads.update({ threadId: t.id, title: value });
      break;
  }
}

function verifyStepHash(
  s: ReturnType<CommandDeps["store"]["cutover"]["steps"]>[number],
  current: string,
) {
  const expected = s.state === "applied" ? s.after_hash : s.before_hash;
  const interrupted =
    s.writing === "applied" ? s.after_hash : s.writing === "reverted" ? s.before_hash : null;
  const valid =
    hashImage(s.before) === s.before_hash &&
    hashImage(s.after) === s.after_hash &&
    (current === expected || current === interrupted);
  if (!valid)
    throw new Error(`intervening edit to ${s.kind} ${s.id}; reconcile with journal before retry`);
}

async function applyStep(
  d: CommandDeps,
  s: ReturnType<CommandDeps["store"]["cutover"]["steps"]>[number],
  reverse: boolean,
  goal: "applied" | "reverted",
) {
  const journal = d.store.cutover;
  // An untouched pending target may have been edited after planning. A reversal
  // has no claim on it. A pending write, by contrast, can already be on disk.
  if (reverse && s.state === "pending" && !s.writing) {
    journal.mark(s.seq, goal, null);
    return;
  }
  const current = hashImage(await read(d, s));
  verifyStepHash(s, current);
  const target = reverse ? s.before_hash : s.after_hash;
  if (current !== target) {
    journal.mark(s.seq, current === s.after_hash ? "applied" : "pending", goal);
    await write(d, s, reverse ? s.before : s.after);
    if (hashImage(await read(d, s)) !== target)
      throw new Error(`write verification failed ${s.id}`);
  }
  if (s.state !== goal || s.writing) journal.mark(s.seq, goal, null);
}

export async function replay(d: CommandDeps, reverse = false) {
  const steps = d.store.cutover.steps();
  if (steps.some((s) => s.kind === "file")) await ensureStorageRoot(d);
  const goal = reverse ? "reverted" : "applied";
  for (const s of reverse ? steps.reverse() : steps) await applyStep(d, s, reverse, goal);
}
