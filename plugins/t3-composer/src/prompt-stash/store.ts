import { diffWordsWithSpace } from "diff";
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

function isValidMention(value: unknown): value is ComposerMention {
  if (!isRecord(value)) return false;
  return (
    typeof value.from === "number" &&
    typeof value.to === "number" &&
    typeof value.label === "string" &&
    typeof value.kind === "string"
  );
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

  const mentions = Array.isArray(raw.mentions) ? raw.mentions.filter(isValidMention) : [];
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

// Compare each unchanged span separately. Composer offsets are UTF-16 positions,
// so advance by the string length, not the diff's word count.
export function editedMentions(entry: PromptStashEntry, text: string) {
  if (!entry.mentions.length || entry.text === text) return entry.mentions;
  const changes = diffWordsWithSpace(entry.text, text, { maxEditLength: 1024 });
  if (!changes) throw new Error("Edit too large to preserve mentions. Save smaller changes.");
  let before = 0,
    after = 0;
  const kept: ComposerMention[] = [];
  for (const change of changes) {
    const length = change.value.length;
    if (!change.added && !change.removed) {
      const shift = after - before;
      for (const m of entry.mentions) {
        if (m.from >= before && m.to <= before + length)
          kept.push({ ...m, from: m.from + shift, to: m.to + shift });
      }
    }
    if (!change.added) before += length;
    if (!change.removed) after += length;
  }
  return kept;
}
