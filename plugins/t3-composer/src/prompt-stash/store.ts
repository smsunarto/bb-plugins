import { diffArrays } from "diff";
import type { ComposerAttachment, ComposerMention } from "@get-bb/plugin-sdk/app";

export const PROMPT_STASH_STORAGE_KEY = "t3-composer:prompt-stash:v1";

export const ATTACHMENT_EXPIRY_MS = 24 * 60 * 60 * 1000;

export interface PromptStashContext {
  scopeKind: "thread" | "new-thread" | "queued-message" | "threads";
  threadId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  environmentId?: string | null;
  environmentLabel?: string | null;
  providerId?: string | null;
  model?: string | null;
  reasoningLevel?: string | null;
  serviceTier?: string | null;
  permissionMode?: string | null;
}

export interface PromptStashEntry {
  id: string;
  title: string;
  revision: number;
  createdAt: number;
  text: string;
  mentions: readonly ComposerMention[];
  attachments: readonly ComposerAttachment[];
  context: PromptStashContext;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidMention(value: unknown, length: number): value is ComposerMention {
  if (!isRecord(value)) return false;
  return (
    typeof value.from === "number" &&
    typeof value.to === "number" &&
    Number.isInteger(value.from) &&
    Number.isInteger(value.to) &&
    value.from >= 0 &&
    value.from < value.to &&
    value.to <= length &&
    typeof value.label === "string" &&
    typeof value.kind === "string"
  );
}

export function validMentions(mentions: unknown, text: string): ComposerMention[] {
  return Array.isArray(mentions)
    ? mentions.filter((m): m is ComposerMention => isValidMention(m, text.length))
    : [];
}

function isValidAttachment(value: unknown): value is ComposerAttachment {
  if (!isRecord(value)) return false;
  return (
    (value.type === "localFile" || value.type === "localImage") &&
    typeof value.path === "string" &&
    typeof value.name === "string"
  );
}

function normalizeScopeKind(value: unknown): PromptStashContext["scopeKind"] {
  if (
    value === "thread" ||
    value === "new-thread" ||
    value === "queued-message" ||
    value === "threads"
  ) {
    return value;
  }
  return "new-thread";
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

export function normalizeEntry(raw: unknown): PromptStashEntry | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || raw.id.length === 0) return null;
  if (typeof raw.createdAt !== "number" || !Number.isFinite(raw.createdAt)) return null;
  if (typeof raw.text !== "string") return null;

  const mentions = validMentions(raw.mentions, raw.text);
  const attachments = Array.isArray(raw.attachments)
    ? raw.attachments.filter(isValidAttachment)
    : [];
  const rawContext = isRecord(raw.context) ? raw.context : {};

  return {
    id: raw.id,
    title: templateTitle(typeof raw.title === "string" ? raw.title : raw.text, attachments),
    revision: 0,
    createdAt: raw.createdAt,
    text: raw.text,
    mentions,
    attachments,
    context: {
      scopeKind: normalizeScopeKind(rawContext.scopeKind),
      threadId: optionalString(rawContext.threadId),
      projectId: optionalString(rawContext.projectId),
      projectName: optionalString(rawContext.projectName),
      environmentId: optionalString(rawContext.environmentId),
      environmentLabel: optionalString(rawContext.environmentLabel),
      providerId: optionalString(rawContext.providerId),
      model: optionalString(rawContext.model),
      reasoningLevel: optionalString(rawContext.reasoningLevel),
      serviceTier: optionalString(rawContext.serviceTier),
      permissionMode: optionalString(rawContext.permissionMode),
    },
  };
}

export function hasExpiredAttachments(entry: PromptStashEntry, now = Date.now()): boolean {
  return entry.attachments.length > 0 && now - entry.createdAt >= ATTACHMENT_EXPIRY_MS;
}

export function templateTitle(text: string, attachments: readonly ComposerAttachment[] = []) {
  return (text.trim() || attachments[0]?.name || "Untitled template").split(/[\r\n]/u)[0]!.trim();
}

// Leave the browser copy intact until the entire batch has been acknowledged.
export async function migrateTemplates(add: (entries: PromptStashEntry[]) => Promise<unknown>) {
  const raw = localStorage.getItem(PROMPT_STASH_STORAGE_KEY);
  if (!raw) return;
  const items: unknown = JSON.parse(raw);
  if (!Array.isArray(items)) throw new Error("Invalid saved drafts");
  const entries = items.map(normalizeEntry);
  if (entries.some((e) => !e)) throw new Error("Invalid saved draft");
  await add(entries.filter((e) => e !== null));
  if (localStorage.getItem(PROMPT_STASH_STORAGE_KEY) === raw)
    localStorage.removeItem(PROMPT_STASH_STORAGE_KEY);
}

function literal(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

// A saved range is authoritative, even in "@app.tsx-related" or Chinese
// prose. Accept its existing continuation as part of the unchanged span,
// but don't bind an old target to a newly extended path like @app.tsx.bak.
function mentionTokens(entry: PromptStashEntry, labels: string[]) {
  const continuation = /[\p{L}\p{N}_/-]|\.\w/uy;
  const known = new Map<string, Set<string>>();
  for (const [i, m] of entry.mentions.entries()) {
    const label = labels[i]!;
    if (!label) continue;
    const adjacent = known.get(label) ?? new Set<string>();
    continuation.lastIndex = m.to;
    const suffix = continuation.exec(entry.text)?.[0];
    if (suffix) adjacent.add(suffix);
    known.set(label, adjacent);
  }
  const alternatives = [...known]
    .sort(([a], [b]) => b.length - a.length)
    .map(([label, adjacent]) => {
      const guards = [`(?!${continuation.source})`];
      if (adjacent.size) guards.push(`(?=${[...adjacent].map(literal).join("|")})`);
      return literal(label) + `(?:${guards.join("|")})`;
    });
  return new RegExp([...alternatives, "\\s+", "[\\p{L}\\p{N}_]+", "."].join("|"), "gsu");
}

function occurrences(tokens: string[]) {
  const positions = new Map<string, number[]>();
  let offset = 0;
  for (const token of tokens) {
    const offsets = positions.get(token) ?? [];
    offsets.push(offset);
    positions.set(token, offsets);
    offset += token.length;
  }
  return positions;
}

// For repeated identical labels, use surrounding text to disambiguate an
// insertion or deletion. Never attribute one mention to two occurrences.
function alignedOffsets(before: string[], after: string[]) {
  const changes = diffArrays(before, after, { maxEditLength: 1024 });
  if (!changes)
    throw new Error("Edit too large to preserve repeated mentions. Save smaller changes.");
  const offsets = new Map<number, number>();
  let from = 0,
    to = 0;
  for (const change of changes) {
    for (const token of change.value) {
      if (!change.added && !change.removed) offsets.set(from, to);
      if (!change.added) from += token.length;
      if (!change.removed) to += token.length;
    }
  }
  return offsets;
}

export function editedMentions(entry: PromptStashEntry, text: string) {
  if (!entry.mentions.length || entry.text === text) return entry.mentions;
  const labels = entry.mentions.map((m) => entry.text.slice(m.from, m.to));
  const matcher = mentionTokens(entry, labels);
  const before = entry.text.match(matcher) ?? [];
  const after = text.match(matcher) ?? [];
  const oldPositions = occurrences(before);
  const newPositions = occurrences(after);
  let aligned: Map<number, number> | undefined;
  const kept: ComposerMention[] = [];
  for (const [i, m] of entry.mentions.entries()) {
    const label = labels[i]!;
    const old = oldPositions.get(label);
    const next = newPositions.get(label);
    if (!old || !next || !label) continue;
    const index = old.indexOf(m.from);
    if (index < 0) continue;
    // Equal counts preserve each occurrence in order, even when the surrounding
    // paragraph was moved or rewritten entirely.
    const from =
      old.length === next.length
        ? next[index]
        : (aligned ??= alignedOffsets(before, after)).get(m.from);
    if (from !== undefined) kept.push({ ...m, from, to: from + label.length });
  }
  return kept.sort((a, b) => a.from - b.from);
}
