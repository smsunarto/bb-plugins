// Saves a task's title and description as they're typed, and keeps what was typed until the server has it.
//
// Each field being edited has a draft: the text typed, and the values it may have been typed over (yoji's
// shared/noteDrafts.ts rules). A draft is sent after a pause in typing, one request per field at a time with the latest
// text winning, and it's dropped only once the server confirms that text. A failed save keeps the draft, marks it
// failed for the page to show with Retry, and is sent again when the server is reachable again. Drafts live at module
// level and in localStorage, so leaving the task, the page or the app doesn't lose them; opening the task again
// decides whether to send, drop or ask about a draft (restoreNote).
import { useSyncExternalStore } from "react";
import { noteBases, restoreNote, type NoteDraft } from "../../shared/noteDrafts";
import { errorText, onReconnected, run } from "./data";

export type Field = "title" | "notes";

export interface Draft extends NoteDraft {
  /** Why the last save failed, until the next attempt. */
  failed?: string;
  /** Opened again after the field changed elsewhere too: waits for Keep mine or Use theirs instead of sending. */
  conflict?: true;
}

/** How long typing pauses before the draft is sent. */
export const SAVE_PAUSE_MS = 400;
const STORAGE_KEY = "scott-workspace.drafts";

/** Drafts by `${id}:${field}`, starting from what an earlier page left in localStorage. */
const drafts = new Map<string, Draft>(load());
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlight = new Set<string>();
const listeners = new Set<() => void>();

let listening = false;
/** Sends failed drafts again each time the server is reachable again, from the first draft on. */
function listen(): void {
  if (listening) return;
  listening = true;
  onReconnected(retry);
}

const key = (id: string, field: Field) => `${id}:${field}`;
const parse = (k: string): [string, Field] => {
  const at = k.lastIndexOf(":");
  return [k.slice(0, at), k.slice(at + 1) as Field];
};

function load(): [string, Draft][] {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    return raw
      ? (Object.entries(JSON.parse(raw) as Record<string, Draft>) as [string, Draft][])
      : [];
  } catch {
    return [];
  }
}

function changed(): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(drafts)));
  } catch {
    // Storage full or unavailable: the draft still lives for this session.
  }
  for (const l of listeners) l();
}

/** The draft for a field, if one is waiting for the server. */
export const draftOf = (id: string, field: Field): Draft | undefined => drafts.get(key(id, field));

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The draft for a field, or what `pick` takes from it, redrawing only when that changes. */
export function useDraft(id: string, field: Field): Draft | undefined;
export function useDraft<T>(id: string, field: Field, pick: (d: Draft | undefined) => T): T;
export function useDraft(
  id: string,
  field: Field,
  pick: (d: Draft | undefined) => unknown = (d) => d,
): unknown {
  const snap = () => pick(drafts.get(key(id, field)));
  return useSyncExternalStore(subscribe, snap, snap);
}

/** Records what was typed over `saved` (the value the task holds) and sends it after a pause. */
export function edit(id: string, field: Field, value: string, saved: string): void {
  listen();
  const k = key(id, field);
  const d = drafts.get(k);
  // Typing over a conflict builds on the draft, so it's kept as typed.
  drafts.set(k, { notes: value, from: d ? noteBases(d.from, saved) : [saved], at: Date.now() });
  changed();
  clearTimeout(timers.get(k));
  timers.set(
    k,
    setTimeout(() => {
      timers.delete(k);
      void send(k);
    }, SAVE_PAUSE_MS),
  );
}

/** Sends a field's draft now, as leaving the field or the task does. */
export function flush(id: string, field: Field): void {
  const k = key(id, field);
  clearTimeout(timers.get(k));
  timers.delete(k);
  if (drafts.has(k)) void send(k);
}

/** Sends every failed draft again. */
export function retry(): void {
  for (const [k, d] of drafts) if (d.failed) void send(k);
}

/** Sends a field's failed draft again. */
export function retryField(id: string, field: Field): void {
  void send(key(id, field));
}

/** Drops a field's draft, keeping what the task holds. */
export function discard(id: string, field: Field): void {
  const k = key(id, field);
  clearTimeout(timers.get(k));
  timers.delete(k);
  if (drafts.delete(k)) changed();
}

/**
 * What opening a task does with a draft left from before: `none` when there's nothing to keep, `apply` (sent again)
 * when the task still holds what the draft was typed over, `conflict` when it changed elsewhere too.
 */
export function reopen(id: string, field: Field, current: string): "none" | "apply" | "conflict" {
  listen();
  const k = key(id, field);
  const d = drafts.get(k);
  if (!d || inFlight.has(k) || timers.has(k)) return d ? "apply" : "none";
  const r = restoreNote(d, current);
  if (r === "clear") {
    drafts.delete(k);
    changed();
    return "none";
  }
  if (r === "apply") void send(k);
  else if (!d.conflict) {
    drafts.set(k, { ...d, conflict: true });
    changed();
  }
  return r;
}

/** Keeps a conflicting draft over the newer value: sends it as typed. */
export function keepMine(id: string, field: Field, current: string): void {
  const k = key(id, field);
  const d = drafts.get(k);
  if (!d) return;
  drafts.set(k, { ...d, conflict: undefined, from: noteBases(d.from, current) });
  changed();
  void send(k);
}

async function send(k: string): Promise<void> {
  if (inFlight.has(k)) return;
  const d = drafts.get(k);
  if (!d || d.conflict) return;
  const [id, field] = parse(k);
  const value = d.notes;
  inFlight.add(k);
  drafts.set(k, { ...d, failed: undefined, from: noteBases(d.from, value) });
  changed();
  try {
    await run({ kind: "updateTask", id, patch: { [field]: value } });
    const now = drafts.get(k);
    if (now && now.notes === value && !timers.has(k)) drafts.delete(k);
  } catch (e) {
    const now = drafts.get(k);
    if (now) drafts.set(k, { ...now, failed: errorText(e) });
  } finally {
    inFlight.delete(k);
    changed();
  }
  // Typed again while this one was out: send the newer text, unless a pause timer will.
  const next = drafts.get(k);
  if (next && !next.failed && next.notes !== value && !timers.has(k)) void send(k);
}
