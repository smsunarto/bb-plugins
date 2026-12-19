import { useSyncExternalStore } from "react";
import type { ComposerAttachment, ComposerMention } from "@get-bb/plugin-sdk/app";
import { nanoid } from "nanoid";

export const PROMPT_STASH_STORAGE_KEY = "t3-composer:prompt-stash:v1";
export const MAX_PROMPT_STASHES = 100;
export const ATTACHMENT_EXPIRY_MS = 24 * 60 * 60 * 1000;
const STASH_CHANGED_EVENT = "t3-composer:prompt-stash-changed";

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
  createdAt: number;
  text: string;
  mentions: readonly ComposerMention[];
  attachments: readonly ComposerAttachment[];
  context: PromptStashContext;
}

export interface SavePromptStashInput {
  text: string;
  mentions: readonly ComposerMention[];
  attachments: readonly ComposerAttachment[];
  context: PromptStashContext;
  createdAt?: number;
}

export type SavePromptStashResult =
  | { ok: true; entry: PromptStashEntry; count: number }
  | { ok: false; error: string };

let cachedRaw: string | null | undefined;
let cachedEntries: readonly PromptStashEntry[] = [];
const EMPTY_STASHES: readonly PromptStashEntry[] = [];

function getStorage(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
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

function optionalString(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return value;
  return typeof value === "string" ? value : undefined;
}

function normalizeEntry(raw: unknown): PromptStashEntry | null {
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

function parseStashes(raw: string | null): readonly PromptStashEntry[] {
  if (!raw) return EMPTY_STASHES;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return EMPTY_STASHES;
    const valid: PromptStashEntry[] = [];
    for (const item of parsed) {
      const normalized = normalizeEntry(item);
      if (normalized) valid.push(normalized);
    }
    return valid;
  } catch {
    return EMPTY_STASHES;
  }
}

function notifyStashChanged(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(STASH_CHANGED_EVENT));
  }
}

/**
 * Reads all stashed drafts from localStorage (newest first).
 * Never auto-deletes stashes based on age.
 */
export function readPromptStashes(): readonly PromptStashEntry[] {
  const storage = getStorage();
  if (!storage) return EMPTY_STASHES;
  let raw: string | null = null;
  try {
    raw = storage.getItem(PROMPT_STASH_STORAGE_KEY);
  } catch {
    return EMPTY_STASHES;
  }
  if (raw === cachedRaw) return cachedEntries;
  cachedRaw = raw;
  cachedEntries = parseStashes(raw);
  return cachedEntries;
}

function writePromptStashes(
  entries: readonly PromptStashEntry[],
): { ok: true } | { ok: false; error: string } {
  const storage = getStorage();
  if (!storage) {
    return { ok: false, error: "Browser storage is unavailable." };
  }
  const serialized = JSON.stringify(entries);
  try {
    storage.setItem(PROMPT_STASH_STORAGE_KEY, serialized);
    cachedRaw = serialized;
    cachedEntries = entries;
    notifyStashChanged();
    return { ok: true };
  } catch (cause) {
    return {
      ok: false,
      error:
        cause instanceof Error && cause.message
          ? `Could not save stash: ${cause.message}`
          : "Could not save stash to browser storage.",
    };
  }
}

/** Saves a new stash at the front of the list (capped at 100 entries). */
export function savePromptStash(input: SavePromptStashInput): SavePromptStashResult {
  const entry: PromptStashEntry = {
    id: nanoid(),
    createdAt: input.createdAt ?? Date.now(),
    text: input.text,
    mentions: [...input.mentions],
    attachments: [...input.attachments],
    context: { ...input.context },
  };
  const existing = readPromptStashes();
  const next = [entry, ...existing].slice(0, MAX_PROMPT_STASHES);
  const written = writePromptStashes(next);
  if (!written.ok) return written;
  return { ok: true, entry, count: next.length };
}

/** Deletes a single stash by id. Returns the deleted entry if found. */
export function deletePromptStash(id: string): PromptStashEntry | null {
  const existing = readPromptStashes();
  const found = existing.find((entry) => entry.id === id) ?? null;
  if (!found) return null;
  const next = existing.filter((entry) => entry.id !== id);
  const written = writePromptStashes(next);
  return written.ok ? found : null;
}

export function hasExpiredAttachments(entry: PromptStashEntry, now = Date.now()): boolean {
  return entry.attachments.length > 0 && now - entry.createdAt >= ATTACHMENT_EXPIRY_MS;
}

export function stashPreviewText(entry: PromptStashEntry, maxLength = 160): string {
  const collapsed = entry.text.replace(/\s+/gu, " ").trim();
  if (collapsed.length === 0) {
    return entry.attachments.length === 1
      ? "(1 attachment)"
      : entry.attachments.length > 1
        ? `(${entry.attachments.length} attachments)`
        : "(Empty draft)";
  }
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`;
}

export function stashContextTag(context: PromptStashContext): string | null {
  const parts: string[] = [];
  const project = context.projectName?.trim() || context.projectId?.trim();
  if (project) parts.push(project);
  const env = context.environmentLabel?.trim();
  if (env && env !== project) parts.push(env);
  if (parts.length > 0) return parts.join(" · ");
  if (context.scopeKind === "new-thread") return "New thread";
  if (context.scopeKind === "thread") return "Thread";
  return null;
}

export function formatStashTimestamp(createdAt: number, now = Date.now()): string {
  const deltaMs = Math.max(0, now - createdAt);
  const seconds = Math.floor(deltaMs / 1000);
  if (seconds < 45) return "Just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(createdAt).toLocaleDateString();
}

function subscribe(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === PROMPT_STASH_STORAGE_KEY) {
      cachedRaw = undefined;
      listener();
    }
  };
  window.addEventListener(STASH_CHANGED_EVENT, listener);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(STASH_CHANGED_EVENT, listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function usePromptStashes(): readonly PromptStashEntry[] {
  return useSyncExternalStore(subscribe, readPromptStashes, () => EMPTY_STASHES);
}

/** For tests: clear cached snapshot after external localStorage mutations. */
export function resetPromptStashCacheForTest(): void {
  cachedRaw = undefined;
  cachedEntries = EMPTY_STASHES;
}
