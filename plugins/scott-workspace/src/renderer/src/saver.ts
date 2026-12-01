// Saves a task's title and description as they're typed, and keeps what was typed until the server has it.
//
// Each field being edited has a draft: the text typed, and the values it may have been typed over (yoji's
// shared/noteDrafts.ts rules). A draft is sent after a pause in typing, one request per field at a time with the latest
// text winning, and it's dropped only once the server confirms that text. A failed save keeps the draft, marks it
// failed for the page to show with Retry, and is tried again after each read that reaches the server. Drafts live at
// module level and in localStorage, one key per task and field, so leaving the task, the page or the app doesn't lose
// them, and two tabs each keep their own.
//
// A draft's `from` starts as the text the field showed when typing began, not what the task holds by then: a save from
// another window that lands while this field is focused isn't on screen, so it isn't something this draft was typed
// over. Every send first checks the draft against what the task holds now (restoreNote): a draft the task already
// holds is dropped, one typed over a value that has since changed elsewhere waits for Keep mine or Use theirs, and a
// draft for a deleted task is dropped. The server makes the same check as it writes (the op's `from`) and refuses with
// `conflict` when this page hadn't seen the other save yet. So no save, retry, reconnect or reopen writes over an edit
// made in another window.
import { useSyncExternalStore } from "react";
import { restoreNote, type NoteDraft } from "../../shared/noteDrafts";
import { errorText, getConn, getModel, onServerReached, refresh, run } from "./data";

export type Field = "title" | "notes";

export interface Draft extends NoteDraft {
  /** Why the last save failed, until the next attempt. */
  failed?: string;
  /** The field changed elsewhere too: waits for Keep mine or Use theirs instead of sending. */
  conflict?: true;
}

/** How long typing pauses before the draft is sent. */
export const SAVE_PAUSE_MS = 400;
/** Each draft is stored under this prefix and its `${id}:${field}`. */
const STORAGE_PREFIX = "scott-workspace.draft:";
/** Where round 1 kept every draft in one value; read once and moved to per-draft keys. */
const LEGACY_KEY = "scott-workspace.drafts";

/** Drafts by `${id}:${field}`, starting from what earlier pages left in localStorage. */
const drafts = new Map<string, Draft>(load());
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlight = new Set<string>();
const listeners = new Set<() => void>();

let listening = false;
/** From the first draft on, tries failed drafts again after each read that reaches the server. */
function listen(): void {
  if (listening) return;
  listening = true;
  onServerReached(retry);
}

const key = (id: string, field: Field) => `${id}:${field}`;
const parse = (k: string): [string, Field] => {
  const at = k.lastIndexOf(":");
  return [k.slice(0, at), k.slice(at + 1) as Field];
};

function load(): [string, Draft][] {
  const out = new Map<string, Draft>();
  try {
    const store = globalThis.localStorage;
    if (!store) return [];
    const legacy = store.getItem(LEGACY_KEY);
    if (legacy) {
      for (const [k, d] of Object.entries(JSON.parse(legacy) as Record<string, Draft>)) {
        out.set(k, d);
        store.setItem(STORAGE_PREFIX + k, JSON.stringify(d));
      }
      store.removeItem(LEGACY_KEY);
    }
    for (let i = 0; i < store.length; i++) {
      const name = store.key(i);
      if (!name?.startsWith(STORAGE_PREFIX)) continue;
      const raw = store.getItem(name);
      if (raw) out.set(name.slice(STORAGE_PREFIX.length), JSON.parse(raw) as Draft);
    }
  } catch {
    // Unreadable storage: start without the earlier drafts.
  }
  return [...out];
}

/** Stores one field's draft, or removes it when it's gone, and redraws. Other drafts' keys are left alone. */
function changed(k: string): void {
  try {
    const d = drafts.get(k);
    if (d) globalThis.localStorage?.setItem(STORAGE_PREFIX + k, JSON.stringify(d));
    else globalThis.localStorage?.removeItem(STORAGE_PREFIX + k);
  } catch {
    // Storage full or unavailable: the draft still lives for this session.
  }
  for (const l of listeners) l();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** The draft for a field, if one is waiting for the server. */
export const draftOf = (id: string, field: Field): Draft | undefined => drafts.get(key(id, field));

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

/**
 * Records `value`, typed in a field that showed `shown` just before, and sends it after a pause. `shown` starts a new
 * draft's `from`; a draft already waiting keeps its own, and stays in conflict until Keep mine or Use theirs.
 */
export function edit(id: string, field: Field, value: string, shown: string): void {
  listen();
  const k = key(id, field);
  const d = drafts.get(k);
  drafts.set(
    k,
    d ? { ...d, notes: value, at: Date.now() } : { notes: value, from: [shown], at: Date.now() },
  );
  // Stored at once, so a reload or a phone suspending the page inside the pause keeps what was typed.
  changed(k);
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
  void send(k);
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
  if (drafts.delete(k)) changed(k);
}

/**
 * Keeps a conflicting draft over what the task holds now, and sends it. Reads first, so "now" is the other window's
 * save rather than what this page held when the server refused; until a read lands, the server refuses again.
 */
export async function keepMine(id: string, field: Field): Promise<void> {
  await refresh();
  const k = key(id, field);
  const d = drafts.get(k),
    now = held(id, field);
  if (!d || now === undefined) return;
  drafts.set(k, { ...d, conflict: undefined, from: addBase(d.from, now) });
  changed(k);
  void send(k);
}

/** The server refused a save because the field changed elsewhere (EditConflict, refusal code `conflict`). */
const isConflict = (e: unknown): boolean =>
  typeof e === "object" && e !== null && (e as { code?: unknown }).code === "conflict";

/**
 * Adds a value the field may have been saved as. The first base, what the field showed when typing began, always stays,
 * so failed sends while typing on can't push it out and make the task look changed elsewhere; at most four are kept
 * (validators.ts bounds `from` the same).
 */
function addBase(from: readonly string[], value: string): string[] {
  if (from.includes(value)) return [...from];
  const [first, ...rest] = from;
  return first === undefined ? [value] : [first, ...[...rest, value].slice(-3)];
}

type Decision = "none" | "apply" | "conflict" | "wait";

/**
 * Opening a task decides what to do with a draft left from before: send it, drop it, or ask. Answers `wait` while the
 * draft is still being typed or sent, or before the workspace has loaded.
 */
export function reopen(id: string, field: Field): Decision {
  listen();
  const k = key(id, field);
  if (inFlight.has(k) || timers.has(k)) return "wait";
  const r = decide(k);
  if (r === "apply") void send(k);
  return r;
}

/** What the task holds for a field now; undefined when the task is gone. */
const held = (id: string, field: Field): string | undefined => getModel().task(id)?.[field];

/** Checks a draft against the task before it's sent, dropping it or marking a conflict as restoreNote says. */
function decide(k: string): Decision {
  const d = drafts.get(k);
  if (!d) return "none";
  if (d.conflict) return "conflict";
  if (!getConn().ready) return "wait";
  const now = held(...parse(k));
  const r = now === undefined ? "clear" : restoreNote(d, now);
  if (r === "clear") {
    drafts.delete(k);
    changed(k);
    return "none";
  }
  if (r === "conflict") {
    drafts.set(k, { ...d, failed: undefined, conflict: true });
    changed(k);
  }
  return r;
}

async function send(k: string): Promise<void> {
  if (inFlight.has(k) || decide(k) !== "apply") return;
  const d = drafts.get(k)!;
  const [id, field] = parse(k);
  const value = d.notes;
  inFlight.add(k);
  drafts.set(k, { ...d, failed: undefined, from: addBase(d.from, value) });
  changed(k);
  try {
    await run({ kind: "updateTask", id, patch: { [field]: value }, from: { [field]: d.from } });
    const now = drafts.get(k);
    if (now && now.notes === value && !timers.has(k)) drafts.delete(k);
  } catch (e) {
    const now = drafts.get(k);
    // Another window saved first: keep the draft and ask, as decide() does when this page already knows, and read the
    // other save so Use theirs shows it and Keep mine replaces it.
    if (isConflict(e)) void refresh();
    if (now)
      drafts.set(
        k,
        isConflict(e) ? { ...now, from: d.from, conflict: true } : { ...now, failed: errorText(e) },
      );
  } finally {
    inFlight.delete(k);
    changed(k);
  }
  // Typed again while this one was out: send the newer text, unless a pause timer will.
  const next = drafts.get(k);
  if (next && !next.failed && next.notes !== value && !timers.has(k)) void send(k);
}
